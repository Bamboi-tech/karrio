"""Karrio Monta tracking API implementation.

Karrio trackers for Monta shipments are keyed by the Monta WebshopOrderId
(== the shipment's tracking_number). For each tracker the proxy fetches:

- `GET /order/{id}/events`  -> order event history (received, picked, shipped...)
- `GET /order/{id}/colli`   -> per-box carrier delivery status + T&T codes

Both sources are merged into one normalized Karrio event stream. The overall
status is taken from the collo carrier statuses when available (these reflect
the actual DHL/DPD/PostNL delivery state; a collo that is only pre-announced,
NotYetEnRoute, does not count), falling back to the latest order event — but
only when that event is a carrier event or the order's own fate
(DECISIVE_EVENT_STATUSES). Monta's warehouse steps leave the tracker pending:
Monta flips an order to Shipped the moment its labels exist, and read as
in_transit that emptied the Picked board half an hour after Pick & Print while
the boxes still sat on the floor (2026-09-22/23). Karrio keeps a shipment's
status on a pending tracker, so it only moves on a real carrier scan.

One exception to "colli lead": Monta does not always carry a parcel's last
carrier status onto its collo. A PostNL parcel collected at the pickup point
stays AvailablePickup on GET /colli while the order feed (and the order's own
DeliveryStatusCode) say Collected — SO-Shopify-07416/07511/07559 sat on Out for
Delivery for days after the customer picked them up (2026-10-15). The feed
names the parcel each carrier update is about by its T&T code, so a collo
whose latest feed update is a delivery counts as delivered
(_delivered_on_feed). Only a delivery: it is final for that parcel, while
every other feed verdict may already be stale against the collo (GLS's
Delivered reached the collo 14 hours before the feed on SO-Shopify-06857).

Timestamps: Monta writes times without an offset — ISO-ish on the order/events
feed (`2026-09-10T15:41:14.147`) and Dutch day-first on the collo summary
(`11-9-2026 16:22:39`, no zero padding). The order feed is Europe/Amsterdam
wall clock; the collo time is too, except for the carriers that report in UTC:
DHL and GLS, told by the host of the collo's T&T link (UTC_COLLO_DOMAINS).
Every timestamp is parsed here, localized and emitted as UTC, so a Shipped at
15:41 Amsterdam lands as 13:41Z instead of 15:41Z (seen live on 2026-09-11: the
customer page showed every Monta step two hours late). A value that fits no
known format yields no timestamp rather than an exception: one order with an
odd date must never take the whole tracking batch down with it (the first
collo carrying a carrier status did exactly that on 2026-09-10 — 164 crashed
batches, every Monta tracker frozen for a day).
"""

import karrio.schemas.monta.order_event_response as monta
import karrio.schemas.monta.collo_response as collo_schema

import re
import typing
import datetime
import zoneinfo
import urllib.parse
import karrio.lib as lib
import karrio.core.models as models
import karrio.providers.monta.error as error
import karrio.providers.monta.utils as provider_utils
import karrio.providers.monta.units as provider_units

DATETIME_FORMATS = [
    "%Y-%m-%dT%H:%M:%S.%f%z",
    "%Y-%m-%dT%H:%M:%S%z",
    "%Y-%m-%dT%H:%M:%S.%fZ",
    "%Y-%m-%dT%H:%M:%SZ",
    "%Y-%m-%dT%H:%M:%S.%f",
    "%Y-%m-%dT%H:%M:%S",
    # GET /order/{id}/colli → ShippedCarrierInfo.DeliveryStatusUpdatedAt
    "%d-%m-%Y %H:%M:%S",
    "%d-%m-%Y %H:%M",
]

#: Monta's wall clock. A timestamp without an offset is in this zone, except a
#: collo time from one of the UTC_COLLO_DOMAINS.
MONTA_TIMEZONE = zoneinfo.ZoneInfo("Europe/Amsterdam")

#: Carriers whose collo time is UTC, by the domain of the collo's T&T link.
#: Measured in production (December 2026) against the order event of the same
#: moment, read as Amsterdam: 1079 DHL eCommerce pre-announcements all exactly
#: 60 minutes early (2 hours in September, so UTC and no fixed offset), 9 GLS
#: ones 60 at the median, 7 dhl.de/dhl.com deliveries never less than 74. The
#: 266 PostNL ones are 0 minutes off and 603 DPD deliveries fit Amsterdam too.
UTC_COLLO_DOMAINS = (
    "dhlecommerce.nl",
    "dhl.com",
    "dhl.de",
    "gls-info.nl",
    "gls-group.eu",
    "gls-group.com",
)

#: What a tracking event carries when its source timestamp cannot be read.
PARSE_ERROR_CODE = "PARSING_ERROR"

#: The order-event verdicts that may set the overall status: carrier events
#: and the order's own fate (OrderDeleted, Blocked). Anything else (Unblocked,
#: unknown codes) leaves it pending, and so does a warehouse step whatever its
#: verdict (provider_units.WAREHOUSE_EVENT_CODES).
DECISIVE_EVENT_STATUSES = frozenset(
    [
        "in_transit",
        "out_for_delivery",
        "ready_for_pickup",
        "delivered",
        "delivery_failed",
        "return_to_sender",
        "delivery_delayed",
        "cancelled",
        "on_hold",
    ]
)

#: Collo verdicts that a delivery on the order feed does not override: the
#: carrier saying the parcel failed, went back, was stopped or cancelled.
#: Nothing tells which of the two is newer, and a delivered tracker is never
#: polled again, so a wrong "delivered" here would stick. The collo keeps its
#: own verdict until the carrier changes it.
FEED_DELIVERY_YIELDS_TO = frozenset(
    ["delivery_failed", "return_to_sender", "cancelled", "on_hold"]
)

#: How far a box is on its way to the door. Boxes of one shipment in different
#: statuses put the shipment where its least advanced box is; a pre-announced
#: box (pending) next to one the carrier already has counts as on its way.
#: A status off this path (a failed delivery, a return, a hold) in the mix
#: leaves the shipment in transit.
DELIVERY_STAGES = {
    "pending": 0,
    "in_transit": 0,
    "out_for_delivery": 1,
    "ready_for_pickup": 1,
    "delivered": 2,
}


def parse_tracking_response(
    _response: lib.Deserializable[typing.List[typing.Tuple[str, dict]]],
    settings: provider_utils.Settings,
) -> typing.Tuple[typing.List[models.TrackingDetails], typing.List[models.Message]]:
    responses = _response.deserialize()

    messages: typing.List[models.Message] = sum(
        [
            error.parse_error_response(
                [response, *(response.get("errors") or [])],
                settings,
                tracking_number=number,
            )
            for number, response in responses
        ],
        start=[],
    )
    tracking_details: typing.List[models.TrackingDetails] = []
    for number, response in responses:
        if not (any(response.get("events") or []) or any(response.get("colli") or [])):
            continue
        # One order Monta describes in a shape we cannot read must not abort
        # the batch: every other tracker in it would stay frozen, silently.
        try:
            tracking_details.append(_extract_details(response, settings, number))
        except Exception as exc:  # noqa: BLE001 — anything; the batch must survive
            messages.append(
                models.Message(
                    carrier_id=settings.carrier_id,
                    carrier_name=settings.carrier_name,
                    code=PARSE_ERROR_CODE,
                    message=f"Monta tracking data for {number} could not be parsed: {exc}",
                    details=dict(tracking_number=number),
                )
            )

    return tracking_details, messages


def _extract_details(
    data: dict,
    settings: provider_utils.Settings,
    tracking_number: str,
) -> models.TrackingDetails:
    order_events = [
        lib.to_object(monta.OrderEventResponseType, event)
        for event in (data.get("events") or [])
    ]
    colli = [
        lib.to_object(collo_schema.ColloResponseType, item)
        for item in (data.get("colli") or [])
    ]

    events = [
        models.TrackingEvent(
            **_moment(event.Occured or event.Created),
            code=event.TypeCode,
            description=event.Description or event.TypeCode,
            status=provider_units.to_tracking_status(event.TypeCode, event.Description),
        )
        for event in order_events
    ] + [
        models.TrackingEvent(
            **_moment(
                item.DeliveryStatusUpdated,
                timezone=_collo_timezone(item.TrackAndTraceLink),
            ),
            code=item.DeliveryStatusCode,
            description=lib.text(
                f"Collo {item.Number}",
                item.DeliveryStatusDescription or item.DeliveryStatusCode,
                separator=": ",
            ),
            status=provider_units.to_tracking_status(
                item.DeliveryStatusCode, item.DeliveryStatusDescription
            ),
        )
        for item in colli
        if item.DeliveryStatusCode or item.DeliveryStatusDescription
    ]

    status = _overall_status(order_events, colli)
    tracking_links = [
        item.TrackAndTraceLink for item in colli if item.TrackAndTraceLink
    ]
    tracking_numbers = [
        item.TrackAndTraceCode for item in colli if item.TrackAndTraceCode
    ]

    return models.TrackingDetails(
        carrier_id=settings.carrier_id,
        carrier_name=settings.carrier_name,
        tracking_number=tracking_number,
        events=sorted(
            events, key=lambda event: str(event.timestamp or ""), reverse=True
        ),
        delivered=status == "delivered",
        status=status,
        info=models.TrackingInfo(
            carrier_tracking_link=next(iter(tracking_links), None),
            order_id=tracking_number,
            shipment_package_count=len(colli) or None,
            source="monta",
        ),
        meta=dict(
            webshop_order_id=tracking_number,
            tracking_numbers=tracking_numbers,
            tracking_links=tracking_links,
        ),
    )


def parse_instant(
    value: typing.Optional[str],
    timezone: datetime.tzinfo = MONTA_TIMEZONE,
) -> typing.Optional[datetime.datetime]:
    """A Monta timestamp as an aware UTC datetime, or None when unreadable.

    An offset in the value wins; without one the value is in `timezone`. Both
    Monta spellings are accepted (see DATETIME_FORMATS).
    """
    if not value or not str(value).strip():
        return None
    text = str(value).strip()
    for fmt in DATETIME_FORMATS:
        try:
            parsed = datetime.datetime.strptime(text, fmt)
        except ValueError:
            continue
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone)
        return parsed.astimezone(datetime.timezone.utc)
    return None


def _collo_timezone(link: typing.Optional[str]) -> datetime.tzinfo:
    """The zone of a collo's carrier time, by the host of its T&T link.

    Amsterdam unless that host is, or is under, one of UTC_COLLO_DOMAINS; also
    for a link that is missing or cannot be read."""
    try:
        host = urllib.parse.urlsplit(str(link or "")).hostname or ""
    except ValueError:
        return MONTA_TIMEZONE

    is_utc = any(
        host == domain or host.endswith(f".{domain}") for domain in UTC_COLLO_DOMAINS
    )
    return datetime.timezone.utc if is_utc else MONTA_TIMEZONE


def _moment(
    value: typing.Optional[str],
    timezone: datetime.tzinfo = MONTA_TIMEZONE,
) -> dict:
    """The date/time/timestamp trio of a TrackingEvent, in UTC — the same
    shapes lib.fdate / lib.flocaltime / lib.fiso_timestamp produce."""
    instant = parse_instant(value, timezone)
    if instant is None:
        return dict(date=None, time=None, timestamp=None)
    return dict(
        date=instant.strftime("%Y-%m-%d"),
        time=instant.strftime("%H:%M %p"),
        timestamp=instant.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
    )


def _overall_status(order_events: list, colli: list) -> str:
    """Carrier-level collo statuses lead; order events are the fallback, and
    only a decisive one counts — warehouse steps leave the tracker pending.
    A collo the order feed reports delivered is delivered (_delivered_on_feed),
    unless the collo itself says it failed or went back (FEED_DELIVERY_YIELDS_TO)."""
    delivered = _delivered_on_feed(order_events, colli)
    collo_statuses = [
        status
        for status in (_collo_status(item, delivered) for item in colli)
        if status is not None
    ]
    known = [status for status in collo_statuses if status != "unknown"]

    # A collo that is only pre-announced (NotYetEnRoute) has not been seen by
    # the carrier: DHL sets it at label creation, so it must not hide the
    # order's own fate or a carrier event on the order feed. Colli lead as
    # soon as one of them is past pending.
    if any(status != "pending" for status in known):
        # the least advanced collo dictates the shipment status so a partially
        # delivered multi-box shipment is not delivered until all boxes land
        for name in [status.name for status in list(provider_units.TrackingStatus)]:
            if all(status == name for status in known):
                return name
        return _least_advanced(known)

    latest = next(iter(_newest_first(order_events)), None)

    if latest is None or provider_units.is_warehouse_event(latest.TypeCode):
        return "pending"

    status = provider_units.to_tracking_status(latest.TypeCode, latest.Description)
    return status if status in DECISIVE_EVENT_STATUSES else "pending"


def _collo_status(item, delivered: typing.Set[str]) -> typing.Optional[str]:
    """A collo's own status, or delivered when the order feed says so and the
    collo does not contradict it. None for a collo without any status."""
    own = (
        provider_units.to_tracking_status(
            item.DeliveryStatusCode, item.DeliveryStatusDescription
        )
        if item.DeliveryStatusCode or item.DeliveryStatusDescription
        else None
    )
    if item.TrackAndTraceCode in delivered and own not in FEED_DELIVERY_YIELDS_TO:
        return "delivered"

    return own


def _newest_first(order_events: list) -> list:
    return sorted(
        order_events,
        key=lambda event: str(event.Occured or event.Created or ""),
        reverse=True,
    )


def _delivered_on_feed(order_events: list, colli: list) -> typing.Set[str]:
    """The T&T codes of the colli whose latest order-feed update is a delivery.

    A carrier update on the feed names its parcel ("status update from PostNL
    (3S…): …"); the code is matched as a whole word, never as part of another.
    Whether the update is a delivery is the TypeCode's call alone
    (provider_units.DELIVERED_EVENT_CODES).
    """
    updates = [
        (event, set(re.findall(r"[A-Za-z0-9]+", event.Description or "")))
        for event in _newest_first(order_events)
    ]
    numbers = {item.TrackAndTraceCode for item in colli if item.TrackAndTraceCode}
    latest_update = {
        number: next((event for event, words in updates if number in words), None)
        for number in numbers
    }

    return {
        number
        for number, event in latest_update.items()
        if event is not None and provider_units.is_delivered_event(event.TypeCode)
    }


def _least_advanced(statuses: typing.List[str]) -> str:
    """Where a shipment whose boxes differ in status is (DELIVERY_STAGES).

    In transit when a status is off the path to the door, when the least
    advanced box is still on its way, or when two boxes share a stage in
    different statuses (one out for delivery, one at a pickup point)."""
    if any(status not in DELIVERY_STAGES for status in statuses):
        return "in_transit"

    stage = min(DELIVERY_STAGES[status] for status in statuses)
    least_advanced = {status for status in statuses if DELIVERY_STAGES[status] == stage}

    if stage == 0 or len(least_advanced) > 1:
        return "in_transit"

    return least_advanced.pop()


def tracking_request(
    payload: models.TrackingRequest,
    settings: provider_utils.Settings,
) -> lib.Serializable:
    request = [dict(webshop_order_id=number) for number in payload.tracking_numbers]

    return lib.Serializable(request, lib.to_dict)
