"""Karrio Monta client proxy."""

import http.client
import urllib.parse
import karrio.lib as lib
import karrio.api.proxy as proxy
import karrio.providers.monta.utils as provider_utils
import karrio.mappers.monta.settings as provider_settings

#: Socket timeouts in seconds. lib.request applies one to every blocking
#: socket operation, so they bound silence, not the whole call. Calls not
#: named here use the SDK default (KARRIO_HTTP_TIMEOUT).
#: Tracking reads run in the background and the next run repeats them: a slow
#: answer costs one cycle, a hanging one must not hold a worker.
TRACKING_TIMEOUT = 20
#: Creating labels books them at the carrier and flips the order to shipped. A
#: call we cut short may still complete at Monta, out of our sight, and the
#: label downloads that follow are the paid result: both get time to finish.
LABEL_TIMEOUT = 120


class Proxy(proxy.Proxy):
    settings: provider_settings.Settings

    @property
    def _headers(self) -> dict:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Basic {self.settings.authorization}",
        }

    def _order_url(self, webshop_order_id: str, *paths: str) -> str:
        return "/".join(
            [
                f"{self.settings.server_url}/order/{urllib.parse.quote(webshop_order_id, safe='')}",
                *[urllib.parse.quote(path, safe="") for path in paths],
            ]
        )

    def get_rates(self, request: lib.Serializable) -> lib.Deserializable[str]:
        """Upsert the Monta order: PUT /order/{id}, falling back to POST /order
        when the order does not exist yet. Monta verifies the delivery address
        here; failures surface as rate messages.

        The upsert response does not carry the computed planning fields
        (PlannedShipmentDate & co) — Monta computes those asynchronously and
        only serves them at read time. So a successful upsert is followed by a
        GET of the same order and the fresher read view is merged over the
        upsert body. A failing GET degrades to the upsert body alone: it must
        never turn a successful registration into a rate failure."""
        payload = request.serialize()
        order = lib.to_json(payload["order"])

        response = lib.request(
            url=self._order_url(payload["webshop_order_id"]),
            data=order,
            method="PUT",
            trace=self.trace_as("json"),
            headers=self._headers,
            on_error=provider_utils.error_decoder,
        )

        if self._order_not_found(lib.to_dict(response) or {}):
            response = lib.request(
                url=f"{self.settings.server_url}/order",
                data=order,
                method="POST",
                trace=self.trace_as("json"),
                headers=self._headers,
                on_error=provider_utils.error_decoder,
            )

        upserted = lib.to_dict(response)

        if isinstance(upserted, dict) and not provider_utils.request_failed(upserted):
            fetched = lib.failsafe(
                lambda: lib.to_dict(
                    lib.request(
                        url=self._order_url(payload["webshop_order_id"]),
                        method="GET",
                        trace=self.trace_as("json"),
                        headers=self._headers,
                        on_error=provider_utils.error_decoder,
                    )
                )
            )

            if isinstance(fetched, dict) and not provider_utils.request_failed(fetched):
                response = lib.to_json({**upserted, **fetched})

        return lib.Deserializable(response, lib.to_dict)

    @staticmethod
    def _order_not_found(response: dict) -> bool:
        """True when the PUT targeted an order Monta does not know yet.

        Monta signals this either as a plain 404 or as an
        OrderInvalidReasonsResponse (HTTP 400) with reason Code 23
        ("No orders found for webshop order id").
        """
        if response.get("HttpStatus") == 404:
            return True
        return any(
            str(reason.get("Code")) == "23"
            or "no orders found" in (reason.get("Message") or "").lower()
            for reason in response.get("OrderInvalidReasons") or []
        )

    def create_shipment(self, request: lib.Serializable) -> lib.Deserializable[str]:
        """Packing phase chain: register colli, create the shipping labels
        (which marks the order as shipped in Monta), download the label files
        and optionally fetch return label references."""
        payload = request.serialize()
        webshop_order_id = payload["webshop_order_id"]
        errors: list = []

        def request_json(url: str, method: str = "GET", data: dict = None) -> dict:
            """Call Monta and hand the decoded body back as-is.

            Errors are returned rather than collected: only the caller knows
            whether a given failure should stop the chain, and getting that
            wrong is expensive here — step 3 spends money and is skipped
            whenever `errors` is non-empty.
            """
            return lib.to_dict(
                lib.request(
                    url=url,
                    method=method,
                    trace=self.trace_as("json"),
                    headers=self._headers,
                    on_error=provider_utils.error_decoder,
                    **({"data": lib.to_json(data)} if data is not None else {}),
                )
            )

        # 1. idempotency guard: only register colli that don't exist yet.
        #    A failing read is never fatal. Monta answers this GET with "Order
        #    has no shipping boxes." until the first collo exists — the normal
        #    starting state of every order — so letting it reach `errors` would
        #    strand each one packed but unlabeled.
        existing = provider_utils.normalize_colli(
            request_json(self._order_url(webshop_order_id, "colli"))
        )
        existing_numbers = [collo.get("Number") for collo in existing]

        # 2. register the colli the order is still missing, one POST per parcel
        registered = [
            (
                collo,
                request_json(
                    self._order_url(webshop_order_id, "colli"), "POST", data=collo
                ),
            )
            for collo in payload["colli"]
            if collo.get("Number") not in existing_numbers
        ]
        errors.extend(
            response
            for _, response in registered
            if provider_utils.request_failed(response)
            and not provider_utils.collo_already_exists(response)
        )
        colli = [
            # On Code 39 Monta returns the rejection, not the collo — but the
            # collo we sent is the one on the order, so carry that forward.
            collo if provider_utils.request_failed(response) else response
            for collo, response in registered
            if not provider_utils.request_failed(response)
            or provider_utils.collo_already_exists(response)
        ] + existing

        # Grant a retry only with local proof the paid call was never reached.
        # Code 42 returned by label creation/download has no such guarantee.
        purchase_not_attempted = bool(errors) and all(
            failure.get("HttpStatus") in (None, 400)
            and bool(failure.get("OrderInvalidReasons"))
            and all(
                str(reason.get("Code")) == "42"
                for reason in failure["OrderInvalidReasons"]
            )
            for failure in errors
        )

        # 3. create the shipping labels — this flips the order to shipped!
        #    No answer raises: whether Monta created the labels is unknown, so
        #    the call is neither repeated nor reported as not attempted.
        labels = (
            lib.to_dict(
                lib.request(
                    url=(
                        self._order_url(webshop_order_id, "shippinglabels")
                        # Monta's enum is lowercase and it does not fold case:
                        # `labelfiletype=PDF` comes back as "Label file type is
                        # unknown", `pdf` is accepted. Karrio and the ERP field
                        # both spell it in caps, so normalize here rather than
                        # ask every caller to remember.
                        + f"?{urllib.parse.urlencode(dict(labelfiletype=(payload['label_file_type'] or 'pdf').lower()))}"
                    ),
                    method="POST",
                    trace=self.trace_as("json"),
                    headers=self._headers,
                    on_error=provider_utils.error_decoder,
                    timeout=LABEL_TIMEOUT,
                )
            )
            if not any(errors)
            else []
        )

        if isinstance(labels, dict):
            errors.append(labels)
            labels = []

        # 3. download each label file as base64. With one label per collo a
        #    swallowed download failure is a box that ships without a label, so
        #    a failure lands in `errors` — but never stops the other downloads:
        #    the order is already flipped to shipped at this point and every
        #    label that can still be saved should be. The same holds for a
        #    download Monta does not answer.
        def download_failed(failure: dict, file_name: str) -> str:
            errors.append(
                {
                    **failure,
                    "Message": lib.text(
                        f"Label file '{file_name}' download failed",
                        failure.get("Message"),
                        separator=": ",
                    ),
                }
            )
            return ""

        def download(file_name: str) -> str:
            try:
                return lib.request(
                    url=self._order_url(webshop_order_id, "shippinglabels", file_name),
                    method="GET",
                    trace=self.trace_as("json"),
                    headers={
                        "Accept": "application/pdf",
                        "Authorization": f"Basic {self.settings.authorization}",
                    },
                    decoder=lib.encode_base64,
                    on_error=lambda error: download_failed(
                        lib.to_dict(provider_utils.error_decoder(error)) or {},
                        file_name,
                    ),
                    timeout=LABEL_TIMEOUT,
                )
            except (OSError, http.client.IncompleteRead) as error:
                return download_failed(provider_utils.no_answer(error), file_name)

        for label in labels:
            label["file"] = download(label["FileName"]) if label.get("FileName") else ""

        # 4. optional return label references (no file content in Monta v6).
        #    Past the paid call, so no answer is a failure, not an abort.
        try:
            return_labels = (
                request_json(self._order_url(webshop_order_id, "returnlabels"))
                if payload.get("include_return_labels") and any(labels)
                else []
            )
        except (OSError, http.client.IncompleteRead) as error:
            errors.append(provider_utils.no_answer(error))
            return_labels = []

        if provider_utils.request_failed(return_labels):
            errors.append(return_labels)
            return_labels = []

        return lib.Deserializable(
            lib.to_json(
                dict(
                    webshop_order_id=webshop_order_id,
                    colli=[collo for collo in colli if any(collo or {})],
                    labels=labels,
                    # Echo the requested type so the parser can declare what the
                    # files actually are instead of assuming PDF.
                    label_file_type=payload.get("label_file_type"),
                    return_labels=(
                        return_labels if isinstance(return_labels, list) else []
                    ),
                    errors=errors,
                    **(
                        {"purchase_not_attempted": True}
                        if purchase_not_attempted
                        else {}
                    ),
                )
            ),
            lib.to_dict,
        )

    def cancel_shipment(self, request: lib.Serializable) -> lib.Deserializable[str]:
        """DELETE /order/{id} with the note Monta requires. 204 = deleted;
        Monta refuses with code 18/19 once the order is picked/shipped."""
        payload = request.serialize()

        response = lib.request(
            url=self._order_url(payload["webshop_order_id"]),
            # OrderDeleteParameters: the body's one, mandatory field.
            data=lib.to_json(dict(Note=payload["note"])),
            method="DELETE",
            trace=self.trace_as("json"),
            headers=self._headers,
            on_error=provider_utils.error_decoder,
        )

        return lib.Deserializable(response or "{}", lib.to_dict)

    def get_tracking(self, request: lib.Serializable) -> lib.Deserializable[str]:
        """Fetch order events + colli delivery statuses per tracked order."""

        def track(payload: dict) -> tuple:
            webshop_order_id = payload["webshop_order_id"]
            errors: list = []

            def request_json(url: str):
                return lib.to_dict(
                    lib.request(
                        url=url,
                        method="GET",
                        trace=self.trace_as("json"),
                        headers=self._headers,
                        on_error=provider_utils.error_decoder,
                        timeout=TRACKING_TIMEOUT,
                    )
                )

            # An order Monta does not answer for gets an error and no data, so
            # its tracker stays as it was; the rest of the batch goes on.
            try:
                events = request_json(self._order_url(webshop_order_id, "events"))
                colli = request_json(self._order_url(webshop_order_id, "colli"))
            except (OSError, http.client.IncompleteRead) as error:
                events, colli = [], []
                errors.append(provider_utils.no_answer(error))

            if provider_utils.request_failed(events):
                errors.append(events)

            return (
                webshop_order_id,
                dict(
                    events=events if isinstance(events, list) else [],
                    # Shaped like the POST response, whichever shape Monta sent.
                    # An order that carries no boxes yet is not a tracking
                    # failure, so it stays out of `errors`.
                    colli=provider_utils.normalize_colli(colli),
                    errors=errors,
                ),
            )

        responses = lib.run_asynchronously(track, request.serialize())

        return lib.Deserializable(
            responses,
            lambda __: [(number, data) for number, data in __],
        )
