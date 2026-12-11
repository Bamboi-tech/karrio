"""ERP label gate (Bamboi fork).

The dashboard's Buy Label used to walk around every ERP business gate
(hold/refund/address/mode — scenario row 42: a real label was bought for an
order that was ON_HOLD and self_delivery). Every purchase of an ERP-linked
shipment now asks the ERP first; the ERP answers with the exact same
composite gate its own Create Shipping Label button runs.

ERP-linked means the shipment metadata carries the keys the ERP sync stamps
(``karrio_shipment`` / ``sales_order``). Standalone Karrio shipments are not
gated — the fork must stay usable without an ERP.

Doctrine: fail closed. A blocked purchase and an unanswerable ERP both stop
the purchase; only the error message differs. A wrongly bought label costs
money and a manual cancellation in the Monta portal, while an ERP outage is
rare and loud.
"""

import re
import json
import logging
import requests
import uuid

from decouple import config
from django.conf import settings
from django.core.cache import cache

from karrio.server.core.exceptions import APIException

logger = logging.getLogger(__name__)

ERP_LINK_KEYS = ("karrio_shipment", "sales_order")
GATE_PATH = "/api/method/karrio_shipping.api.gates.reserve_label"


class ERPRefusal(APIException):
    """The ERP answered and said no.

    Its own reason is relayed unchanged, so the operator reads in the
    dashboard exactly what the ERP button would have shown. A refusal is the
    gate doing its job, not a fault: Sentry drops this type (settings.apm,
    SENTRY_EXPECTED_EXCEPTIONS). The 424s for an unreachable or unconfigured
    ERP stay plain APIException and keep reporting, because that is the
    outage the doctrine above calls rare and loud.
    """


def _erp_timeout():
    """``(connect, read)`` for every ERP call.

    Connecting is fast or broken, so it stays short. Reading waits on Frappe
    actually running the method, a document save plus its hooks under a busy
    gunicorn, which overran the old flat 5 s on 2026-08-31 while the ERP was
    merely slow (KARRIO-PROD-PYTHON-DJANGO-N, mark_picked).
    """
    return (
        getattr(settings, "ERP_GATE_CONNECT_TIMEOUT", 5),
        getattr(settings, "ERP_GATE_TIMEOUT", 30),
    )


def assert_erp_organization(context) -> None:
    """The configured ERP belongs to one organization (or a single-tenant install)."""
    org = getattr(context, "org", None)
    expected = getattr(settings, "ERP_ORGANIZATION_ID", None)
    if getattr(settings, "MULTI_ORGANIZATIONS", False):
        if not expected or not org or str(org.id) != str(expected):
            raise APIException(
                "ERP is not available to this organization.",
                code="erp_forbidden",
                status_code=403,
            )
    elif org:
        raise APIException(
            "Unexpected ERP organization context.",
            code="erp_forbidden",
            status_code=403,
        )


def is_erp_integration(context) -> bool:
    """Only the dedicated integration user's API token may maintain ERP links."""
    expected = getattr(settings, "ERP_INTEGRATION_USER_ID", None)
    token = getattr(context, "token", None)
    if (
        not expected
        or token is None
        or str(getattr(token, "user_id", "")) != str(expected)
    ):
        return False
    assert_erp_organization(context)
    return str(getattr(getattr(context, "user", None), "id", "")) == str(expected)


def assert_erp_metadata_write(context, metadata, previous=None) -> None:
    """ERP linkage is integration-owned; unrelated user metadata stays editable."""
    before, after = previous or {}, metadata or {}
    if any(before.get(key) != after.get(key) for key in ERP_LINK_KEYS):
        if not is_erp_integration(context):
            raise APIException(
                "ERP shipment links can only be changed by the ERP integration.",
                code="erp_link_protected",
                status_code=403,
            )


def assert_erp_feature_manager(context) -> None:
    assert_erp_organization(context)
    user = getattr(context, "user", None)
    org = getattr(context, "org", None)
    manager = (
        org.organization_users.filter(user_id=user.id, is_admin=True).exists()
        if org and user
        else bool(user and user.is_staff)
    )
    from karrio.server.user.models import Token

    # JWTs represent dashboard users; API tokens represent service access.
    if not manager or isinstance(getattr(context, "token", None), Token):
        raise APIException(
            "Only an ERP organization administrator may change features.",
            code="erp_forbidden",
            status_code=403,
        )


def is_erp_linked(shipment) -> bool:
    metadata = getattr(shipment, "metadata", None) or {}
    return any(key in metadata for key in ERP_LINK_KEYS)


def assert_erp_label_allowed(shipment, context=None) -> str | None:
    """Raise unless the ERP allows a label for this shipment right now.

    No-op for shipments without ERP metadata. For ERP-linked shipments a
    missing configuration, an unreachable ERP and an explicit refusal all
    raise — the refusal carries the ERP's own reason so the operator reads
    the same message the ERP button would show.
    """
    if not is_erp_linked(shipment):
        return

    assert_erp_organization(context)

    url = getattr(settings, "ERP_GATE_URL", None)
    token = getattr(settings, "ERP_GATE_TOKEN", None)
    if not url or not token:
        raise APIException(
            "This shipment is managed by ERP but the ERP label gate is not configured "
            "(ERP_GATE_URL / ERP_GATE_TOKEN) — buy the label via the ERP button instead.",
            code="erp_gate_unconfigured",
            status_code=424,
        )

    metadata = shipment.metadata or {}
    integration = is_erp_integration(context)
    headers = getattr(context, "headers", {}) or {}
    parent_operation = (
        (
            getattr(context, "erp_label_operation_id", None)
            or headers.get("X-Bamboi-Label-Operation")
        )
        if integration
        else None
    )
    operation_id = parent_operation or str(uuid.uuid4())
    try:
        response = requests.post(
            url.rstrip("/") + GATE_PATH,
            json={
                "karrio_shipment_id": shipment.id,
                "karrio_shipment": metadata.get("karrio_shipment"),
                "sales_order": metadata.get("sales_order"),
                "allow_pending_binding": integration,
                "operation_id": operation_id,
                "join_reservation": bool(parent_operation),
            },
            headers={"Authorization": f"token {token}"},
            timeout=_erp_timeout(),
        )
        response.raise_for_status()
        result = (response.json() or {}).get("message") or {}
    except requests.RequestException as error:
        logger.warning("ERP label gate unreachable for %s: %s", shipment.id, error)
        raise APIException(
            "ERP label gate unreachable — the purchase is refused to be safe. "
            "Try again in a moment or buy the label via the ERP button.",
            code="erp_gate_unreachable",
            status_code=424,
        )

    if not result.get("allowed"):
        raise ERPRefusal(
            result.get("reason") or "ERP refused the label purchase for this shipment.",
            code="erp_gate_blocked",
            status_code=409,
        )

    if result.get("reserved") is not True or result.get("operation_id") != operation_id:
        raise APIException(
            "ERP did not confirm the label reservation; purchase refused.",
            code="erp_reservation_missing",
            status_code=424,
        )

    return operation_id if not parent_operation else None


def reject_unattempted_label(shipment, operation_id, error) -> None:
    """Release only a dashboard reservation after proven pre-purchase refusal."""
    from karrio.server.core.exceptions import message_handler

    if (
        not operation_id
        or not isinstance(error, APIException)
        or error.status_code != 424
    ):
        return
    messages = (message_handler(error) or {}).get("messages") or []
    if not messages or not all(
        message.get("carrier_name") == "monta"
        and str(message.get("code")) == "42"
        and isinstance(message.get("details"), dict)
        and message["details"].get("monta_purchase_not_attempted") is True
        for message in messages
    ):
        return
    try:
        response = requests.post(
            settings.ERP_GATE_URL.rstrip("/")
            + "/api/method/karrio_shipping.api.gates.reject_unattempted_label",
            json={"karrio_shipment_id": shipment.id, "operation_id": operation_id},
            headers={"Authorization": f"token {settings.ERP_GATE_TOKEN}"},
            timeout=_erp_timeout(),
        )
        response.raise_for_status()
    except requests.RequestException:
        # Keep the original refusal. An unconfirmed release stays reserved.
        logger.warning(
            "ERP could not confirm rejected label operation %s", operation_id
        )


# ---------------------------------------------------------------------------
# ERP shipment actions (Mark Picked / Mark Out for Delivery / Mark Shipped /
# Record delivery outcome / Cancel — each status step with its undo)
# ---------------------------------------------------------------------------

# Whitelisted @frappe.whitelist() doc methods on the ERP's Karrio Shipment,
# mapped to the argument names each one accepts. This mapping is the only
# source of truth: an action outside it, or an argument name outside its
# tuple, never reaches the ERP. An empty tuple means the method takes no
# arguments and the caller may not send any.
#
# The relay adds no logic of its own beyond that: the ERP enforces its own
# gates (assert_order_not_blocked, assert_self_delivery_allowed) and mirrors
# the resulting erp_status back onto this shipment's metadata by itself.
ERP_SHIPMENT_ACTIONS = {
    "mark_picked": (),
    "unmark_picked": (),
    "mark_out_for_delivery": (),
    "unmark_out_for_delivery": (),
    "mark_shipped": (),
    "unmark_shipped": (),
    "mark_delivered": (),
    "unmark_delivered": (),
    "cancel_shipment": (),
    "record_delivery_outcome": ("outcome", "note"),
    # Overrules Google's hint via the ERP's own Confirm-as-correct door: the
    # ERP re-validates live and refuses anything but a Suspect verdict, so
    # the relay adds no judgement of its own.
    "confirm_address": ("reason",),
    "get_address_review": (),
    # Read-only: the other orders a confirmation would release, named in the
    # "Address is correct" dialog before the press.
    "get_confirmation_scope": (),
    "undo_delivery_outcome": (),
}
RUN_DOC_METHOD_PATH = "/api/method/karrio_shipping.api.gates.run_shipment_action"

# Actions whose audit entry in the ERP is written under the relay's API user
# (karrio-dashboard@bamboi.eu), mapped to the argument that lands on the
# record. The relay appends the signed-in dashboard user to it, so the record
# says which person confirmed — not only which service account relayed it.
# Server-side only: the dashboard cannot send or override this.
ERP_ACTOR_STAMPED_ARGS = {"confirm_address": "reason"}


def dashboard_user_name(user) -> str | None:
    """The name Karrio may keep or pass on for a dashboard user: the display
    name (``full_name``), else the part of the e-mail address before the @.

    Never the full address (decision 2026-12-10, CU-1248uf4cnuw): whatever
    names a user in an event or in shipment metadata stays in Karrio's event
    log and goes out in every webhook delivery. The full address reaches the
    ERP's audit only over the direct relay call (``attribute_dashboard_actor``),
    and the ERP hands names, not addresses, back to Karrio."""
    name = str(getattr(user, "full_name", None) or "").strip() or str(
        getattr(user, "email", None) or ""
    )
    return name.split("@", 1)[0].strip() or None


def attribute_dashboard_actor(action: str, arguments: dict, actor: str = None) -> dict:
    """Return ``arguments`` with the dashboard user appended to the audited
    argument of ``action`` ("<reason> (confirmed by <actor> via Karrio)").

    ``actor`` is the signed-in user's e-mail address. It travels only in this
    direct call to the ERP, which keeps it in its own audit (the Address's
    note and comment, the Sync Log, the order timeline). Karrio does not store
    the outgoing request, and the ERP replaces every e-mail address with a
    name in what it hands back: the answer below (which Karrio's API log
    keeps) and the shipment metadata it writes (karrio_shipping
    ``integration.names.names_for_karrio``).

    Unchanged when the action is not stamped, no actor is known, or the
    argument is empty — an empty reason must still reach the ERP empty, so the
    ERP refuses it instead of accepting the stamp as the reason."""
    field = ERP_ACTOR_STAMPED_ARGS.get(action)
    text = str(arguments.get(field) or "").strip() if field else ""
    if not field or not actor or not text:
        return arguments
    return {**arguments, field: f"{text} (confirmed by {actor} via Karrio)"}


def _erp_error_message(response) -> str:
    """Best-effort human message out of a Frappe error response."""
    try:
        body = response.json() or {}
        messages = json.loads(body.get("_server_messages") or "[]")
        for raw in messages:
            message = (json.loads(raw) or {}).get("message")
            if message:
                # Frappe messages may carry markup; the dashboard shows text.
                return re.sub(r"<[^>]+>", "", message)
        if body.get("exception"):
            return str(body["exception"]).split(":", 1)[-1].strip()
    except (ValueError, TypeError):
        pass
    return "ERP refused the action."


def run_erp_shipment_action(
    shipment, action: str, args: dict = None, actor: str = None
) -> dict:
    """Relay one warehouse action to the ERP's Karrio Shipment document.

    ``args`` carries the method arguments for the actions that take any
    (``record_delivery_outcome``); it is validated against
    ``ERP_SHIPMENT_ACTIONS`` so a caller can never reach an ERP method or an
    ERP argument the fork did not whitelist. ``actor`` is the signed-in
    dashboard user, appended server-side to audited arguments (see
    ``ERP_ACTOR_STAMPED_ARGS``); it never comes from the request body.

    Returns ``{"message": <ERP's own success message>}``, plus whatever extra
    keys the ERP method chose to return next to its message. Raises with the
    ERP's refusal (hold, wrong status, wrong mode) or on transport failure —
    same fail-closed doctrine as the label gate.
    """
    allowed_args = ERP_SHIPMENT_ACTIONS.get(action)
    if allowed_args is None:
        raise APIException(
            "Unknown ERP shipment action.",
            code="erp_action_unknown",
            status_code=400,
        )

    if args is not None and not isinstance(args, dict):
        raise APIException(
            "ERP shipment action arguments must be a JSON object.",
            code="erp_action_invalid_args",
            status_code=400,
        )

    arguments = {key: value for key, value in (args or {}).items()}
    unexpected = sorted(set(arguments) - set(allowed_args))
    if unexpected:
        raise APIException(
            f"Unexpected argument(s) for ERP shipment action '{action}': "
            f"{', '.join(unexpected)}.",
            code="erp_action_invalid_args",
            status_code=400,
        )

    arguments = attribute_dashboard_actor(action, arguments, actor)

    metadata = getattr(shipment, "metadata", None) or {}
    docname = metadata.get("karrio_shipment")
    if not docname:
        raise APIException(
            "This shipment is not linked to an ERP shipment.",
            code="erp_action_unlinked",
            status_code=409,
        )

    url = getattr(settings, "ERP_GATE_URL", None)
    token = getattr(settings, "ERP_GATE_TOKEN", None)
    if not url or not token:
        raise APIException(
            "The ERP link is not configured (ERP_GATE_URL / ERP_GATE_TOKEN) — "
            "run this action from the ERP instead.",
            code="erp_gate_unconfigured",
            status_code=424,
        )

    payload = {"karrio_shipment_id": shipment.id, "action": action}
    if allowed_args:
        # frappe.handler.run_doc_method splats a dict ``args`` into keyword
        # arguments; sending it for every argument-taking action keeps the
        # ERP method on that kwargs path instead of the positional fallback.
        payload["args"] = arguments

    try:
        response = requests.post(
            url.rstrip("/") + RUN_DOC_METHOD_PATH,
            json=payload,
            headers={"Authorization": f"token {token}"},
            timeout=_erp_timeout(),
        )
    except requests.ReadTimeout as error:
        # The request reached the ERP and the ERP went quiet: Frappe may well
        # have finished the action after we stopped listening. Saying
        # "unreachable" here sent the operator straight into a retry that the
        # ERP then refused for being in the wrong status.
        logger.warning("ERP action %s timed out for %s: %s", action, shipment.id, error)
        raise APIException(
            "The ERP did not answer in time — the action may still have gone through. "
            "Reload the shipment before retrying, or run it from the ERP.",
            code="erp_gate_timeout",
            status_code=424,
        )
    except requests.RequestException as error:
        logger.warning(
            "ERP action %s unreachable for %s: %s", action, shipment.id, error
        )
        raise APIException(
            "ERP unreachable — try again in a moment or run this action from the ERP.",
            code="erp_gate_unreachable",
            status_code=424,
        )

    if response.status_code >= 400:
        raise ERPRefusal(
            _erp_error_message(response),
            code="erp_action_refused",
            status_code=409,
        )

    body = (response.json() or {}).get("message")
    if isinstance(body, dict):
        # An action that has more to say than a sentence (confirm-address
        # hands back the id of the draft the ERP rebuilt, so the dashboard
        # can open it) returns ``{"message": ..., <extra keys>}``. The extra
        # keys ride along untouched; ``message`` stays a string so every
        # toast keeps working.
        extra = {key: value for key, value in body.items() if key != "message"}
        return {"message": body.get("message") or "Done.", **extra}
    return {"message": body or "Done."}


# ---------------------------------------------------------------------------
# ERP feature flags (list / toggle)
# ---------------------------------------------------------------------------

# Whitelisted @frappe.whitelist() module methods — the only feature-flag
# surface the fork exposes. Same doctrine as the shipment actions: the ERP
# owns the flags and their validation; the relay only carries them.
FEATURES_LIST_PATH = "/api/method/karrio_shipping.api.features.list_features"
FEATURES_SET_PATH = "/api/method/karrio_shipping.api.features.set_feature"


# The feature registry "barely changes" (dashboard hook), yet every page
# mount used to pay one synchronous ERP round trip for it while holding one
# of the API's request slots. The listing is therefore cached process-wide
# for ERP_FEATURES_CACHE_TTL seconds, read with a short ERP_FEATURES_TIMEOUT
# and, when the ERP cannot answer, served from the last value it did give
# (kept for a week under a second key). A toggle drops the fresh copy and
# patches the stale one so the dashboard never reads a pre-toggle list.
FEATURES_CACHE_KEY = "erp_features:current"
FEATURES_LAST_KNOWN_CACHE_KEY = "erp_features:last_known"
FEATURES_LAST_KNOWN_TTL = 7 * 24 * 3600


def _features_cache_ttl() -> int:
    return getattr(
        settings,
        "ERP_FEATURES_CACHE_TTL",
        config("ERP_FEATURES_CACHE_TTL", default=120, cast=int),
    )


def _features_timeout():
    """``(connect, read)`` for the feature listing and the print-batch poll.

    Both sit on the dashboard's read path, so they may not wait the 30 s a
    document method is allowed: a slow Frappe answers the listing from cache
    and simply misses one status poll.
    """
    connect, _ = _erp_timeout()
    return (
        connect,
        getattr(
            settings,
            "ERP_FEATURES_TIMEOUT",
            config("ERP_FEATURES_TIMEOUT", default=3, cast=int),
        ),
    )


def _post_erp_method(path: str, payload: dict, label: str, timeout=None):
    """POST one whitelisted Frappe method and return the unwrapped ``message``.

    Same fail-closed doctrine as the shipment relays: missing configuration
    and an unreachable ERP raise 424, an ERP refusal raises 409 carrying the
    ERP's own message. ``timeout`` overrides the default ``(connect, read)``
    pair for callers that may not wait the full read budget.
    """
    url = getattr(settings, "ERP_GATE_URL", None)
    token = getattr(settings, "ERP_GATE_TOKEN", None)
    if not url or not token:
        raise APIException(
            "The ERP link is not configured (ERP_GATE_URL / ERP_GATE_TOKEN) — "
            "manage this from the ERP instead.",
            code="erp_gate_unconfigured",
            status_code=424,
        )

    try:
        response = requests.post(
            url.rstrip("/") + path,
            json=payload,
            headers={"Authorization": f"token {token}"},
            timeout=timeout or _erp_timeout(),
        )
    except requests.RequestException as error:
        logger.warning("ERP %s unreachable: %s", label, error)
        raise APIException(
            "ERP unreachable — try again in a moment.",
            code="erp_gate_unreachable",
            status_code=424,
        )

    if response.status_code >= 400:
        raise ERPRefusal(
            _erp_error_message(response),
            code="erp_action_refused",
            status_code=409,
        )

    return (response.json() or {}).get("message")


def run_erp_features_list() -> dict:
    """Relay the ERP's feature-flag listing; returns ``{"features": [...]}``.

    Served from cache for ERP_FEATURES_CACHE_TTL seconds. When the ERP
    cannot answer within ERP_FEATURES_TIMEOUT (or refuses), the last value
    it did give is returned with a warning; only when there is no such
    value does the failure surface, so the dashboard falls back to its own
    defaults exactly as before. A missing configuration is never masked.
    """
    cached = cache.get(FEATURES_CACHE_KEY)
    if cached is not None:
        return cached

    try:
        message = _post_erp_method(
            FEATURES_LIST_PATH, {}, "features list", timeout=_features_timeout()
        )
    except APIException as error:
        last_known = (
            None
            if error.code == "erp_gate_unconfigured"
            else cache.get(FEATURES_LAST_KNOWN_CACHE_KEY)
        )
        if last_known is None:
            raise
        logger.warning(
            "ERP features list unavailable (%s); serving last known value",
            error.code,
        )
        return last_known

    features = message.get("features") if isinstance(message, dict) else message
    result = {"features": features or []}
    cache.set(FEATURES_CACHE_KEY, result, _features_cache_ttl())
    cache.set(FEATURES_LAST_KNOWN_CACHE_KEY, result, FEATURES_LAST_KNOWN_TTL)
    return result


def _remember_feature_toggle(key: str, enabled: bool) -> None:
    """Drop the fresh listing and patch the last-known one after a toggle."""
    cache.delete(FEATURES_CACHE_KEY)
    last_known = cache.get(FEATURES_LAST_KNOWN_CACHE_KEY)
    if last_known is None:
        return
    cache.set(
        FEATURES_LAST_KNOWN_CACHE_KEY,
        {
            "features": [
                (
                    {**feature, "enabled": enabled}
                    if isinstance(feature, dict) and feature.get("key") == key
                    else feature
                )
                for feature in last_known.get("features") or []
            ]
        },
        FEATURES_LAST_KNOWN_TTL,
    )


def run_erp_features_set(key, enabled, actor: str | None = None) -> dict:
    """Relay one feature toggle to the ERP; returns ``{"key", "enabled"}``.

    The ERP validates the key against its own registry — an unknown key is
    its refusal to surface, not ours. Only the payload shape is checked here
    so a malformed request never reaches the ERP.
    """
    if not isinstance(key, str) or not key:
        raise APIException(
            "Feature flag 'key' must be a non-empty string.",
            code="erp_feature_invalid",
            status_code=400,
        )
    if not isinstance(enabled, bool):
        raise APIException(
            "Feature flag 'enabled' must be a boolean.",
            code="erp_feature_invalid",
            status_code=400,
        )

    message = _post_erp_method(
        FEATURES_SET_PATH,
        {"key": key, "enabled": enabled, **({"actor": actor} if actor else {})},
        "feature set",
    )
    result = message if isinstance(message, dict) else {}
    outcome = {"key": result.get("key", key), "enabled": result.get("enabled", enabled)}
    _remember_feature_toggle(outcome["key"], outcome["enabled"])
    return outcome


# ---------------------------------------------------------------------------
# ERP print batches (Pick & Print: one merged PrintNode job per popup row)
# ---------------------------------------------------------------------------

# Every purchase fires the Karrio webhook and the ERP auto-prints that one
# label straight away: ~6 s a label, serial, and a row of mixed carriers
# comes out interleaved. A print batch asks the ERP to HOLD the labels of one
# popup row while the dashboard buys it, then merge them — in the row's print
# order, grouped by carrier — into ONE PrintNode job when the row is
# released. The ERP owns the batch and the feature flag (open answers
# ``enabled: false`` while it is off); these relays only carry the calls.
PRINT_BATCH_OPEN_PATH = "/api/method/karrio_shipping.api.printing.open_print_batch"
PRINT_BATCH_RELEASE_PATH = (
    "/api/method/karrio_shipping.api.printing.release_print_batch"
)
PRINT_BATCH_RETRY_PATH = "/api/method/karrio_shipping.api.printing.retry_print_batch"
# Read-only: where the popup's batches are (labels attached so far, when the
# ERP's safety net releases them). Named batches, or — without names — the
# recent pre-staged ones, which is how the popup finds them after a reload.
PRINT_BATCH_STATUS_PATH = "/api/method/karrio_shipping.api.printing.print_batch_status"
# A popup row is one SKU stack or one mixed order — a few dozen boxes on a
# busy day. The cap only keeps a runaway payload from reaching Frappe.
PRINT_BATCH_MAX_SHIPMENTS = 500
# Frappe's own limit on a document name.
PRINT_BATCH_NAME_MAX_LENGTH = 140
# A pre-staged batch carries the popup row's name (a SKU, an order number)
# in a Data field of the ERP's batch, which holds at most this much.
PRINT_BATCH_ROW_LABEL_MAX_LENGTH = 140
# One status poll covers every batch the popup is watching: one per row.
PRINT_BATCH_STATUS_MAX_NAMES = 50


def validate_print_batch_ids(value, field: str, allow_empty: bool = False) -> list:
    """Check a print-batch id list before it reaches the ERP (or a query).

    A list of non-empty strings, at most PRINT_BATCH_MAX_SHIPMENTS long, order
    kept — for ``open`` that order IS the print order. Raises 400 otherwise.
    """
    if (
        not isinstance(value, list)
        or (not value and not allow_empty)
        or len(value) > PRINT_BATCH_MAX_SHIPMENTS
        or not all(isinstance(item, str) and item.strip() for item in value)
    ):
        bounds = "at most" if allow_empty else "1 to"
        raise APIException(
            f"'{field}' must be a list of {bounds} {PRINT_BATCH_MAX_SHIPMENTS} "
            "shipment ids.",
            code="erp_print_batch_invalid",
            status_code=400,
        )
    return [item.strip() for item in value]


def _print_batch_name(name) -> str:
    if (
        not isinstance(name, str)
        or not name.strip()
        or len(name.strip()) > PRINT_BATCH_NAME_MAX_LENGTH
    ):
        raise APIException(
            f"Print batch name must be a non-empty string of at most "
            f"{PRINT_BATCH_NAME_MAX_LENGTH} characters.",
            code="erp_print_batch_invalid",
            status_code=400,
        )
    return name.strip()


def _print_batch_invalid(message: str) -> APIException:
    return APIException(message, code="erp_print_batch_invalid", status_code=400)


def _row_label(value) -> str | None:
    if value is None:
        return None
    if (
        not isinstance(value, str)
        or len(value.strip()) > PRINT_BATCH_ROW_LABEL_MAX_LENGTH
    ):
        raise _print_batch_invalid(
            f"'row_label' must be a string of at most "
            f"{PRINT_BATCH_ROW_LABEL_MAX_LENGTH} characters."
        )
    return value.strip() or None


def run_erp_print_batch_open(
    shipment_ids, prestaged: bool = False, row_label: str | None = None
) -> dict:
    """Ask the ERP to hold the labels of these shipments for one merged print.

    Returns the ERP's answer untouched: ``{"enabled", "batch", "held",
    "unknown"}`` (plus ``"prestaged"`` from an ERP that knows it). ``batch``
    is None while the ERP's print-batch flag is off; ids in ``unknown`` (not
    ERP-linked, already printed) are not held and keep printing one by one
    on their purchase webhook, as before.

    ``prestaged`` asks for a batch the popup releases later, on its own
    Print ("Labels klaarzetten"), named ``row_label``. Only then do the two
    keys travel: without it the payload is exactly what it was before the
    option existed, so an ERP that predates it sees nothing new. Whether the
    batch really is pre-staged is the ERP's answer (``prestaged: true``),
    never this request.
    """
    ids = validate_print_batch_ids(shipment_ids, "shipment_ids")
    if not isinstance(prestaged, bool):
        raise _print_batch_invalid("'prestaged' must be a boolean.")
    label = _row_label(row_label)

    message = _post_erp_method(
        PRINT_BATCH_OPEN_PATH,
        {
            "karrio_ids": ids,
            **({"prestaged": True, "row_label": label} if prestaged else {}),
        },
        "print batch open",
    )
    return message if isinstance(message, dict) else {}


def run_erp_print_batch_release(name, failed_ids, not_attempted_ids=None) -> dict:
    """Release a held batch: the ERP merges what was bought and prints it.

    ``failed_ids`` are the shipments whose purchase failed — the ERP stops
    waiting for their labels. Idempotent on the ERP side, so a caller that
    lost the answer (timeout) may simply send it again.

    ``not_attempted_ids`` (a pre-staged row's Print) names those of
    ``failed_ids`` no purchase was ever tried for — a Stop, a popup that went
    away. It travels only when given, so a plain release stays the exact
    payload it always was; an ERP that predates it drops the key (Frappe
    passes a whitelisted method only the arguments it declares) and still
    stops waiting for them through ``failed_ids``.
    """
    batch = _print_batch_name(name)
    ids = validate_print_batch_ids(failed_ids, "failed_ids", allow_empty=True)
    never = (
        {}
        if not_attempted_ids is None
        else {
            "not_attempted_ids": validate_print_batch_ids(
                not_attempted_ids, "not_attempted_ids", allow_empty=True
            )
        }
    )

    message = _post_erp_method(
        PRINT_BATCH_RELEASE_PATH,
        {"batch": batch, "failed_ids": ids, **never},
        "print batch release",
    )
    return message if isinstance(message, dict) else {}


def run_erp_print_batch_retry(name) -> dict:
    """Send a released batch to the printer again (the popup's Print again).

    The ERP refuses when there is nothing to retry or its previous PrintNode
    job is not dead yet; that refusal comes back as a 409 carrying the ERP's
    own sentence, which the popup shows in the row.
    """
    message = _post_erp_method(
        PRINT_BATCH_RETRY_PATH,
        {"batch": _print_batch_name(name)},
        "print batch retry",
    )
    return message if isinstance(message, dict) else {}


def run_erp_print_batch_status(names=None) -> dict:
    """Where the popup's print batches are: ``{"batches": [...]}``.

    ``names`` (up to PRINT_BATCH_STATUS_MAX_NAMES batch names) asks about
    those batches, in that order; None or an empty list asks for the recent
    pre-staged batches instead — the popup's way back to rows it pre-staged
    before a reload. Read-only on the ERP side.

    The popup polls named batches every few seconds while a row is being
    bought, so that poll gets the feature listing's short read budget instead
    of the 30 s a document method may take: on an API with two request slots
    a slow Frappe must not park one of them behind a status poll. The list is
    asked once, when the popup opens, and keeps the full read budget: a slow
    ERP must not read as "nothing pre-staged". An answer that is not an
    object reads as "no batches".
    """
    if names is not None and (
        not isinstance(names, list) or len(names) > PRINT_BATCH_STATUS_MAX_NAMES
    ):
        raise _print_batch_invalid(
            f"'batches' must be a list of at most {PRINT_BATCH_STATUS_MAX_NAMES} "
            "print batch names, or null."
        )
    batches = [_print_batch_name(name) for name in names or []]

    message = _post_erp_method(
        PRINT_BATCH_STATUS_PATH,
        {"batches": batches or None},
        "print batch status",
        timeout=_features_timeout() if batches else None,
    )
    return message if isinstance(message, dict) else {"batches": []}
