"""Bamboi fork: the ERP label gate must run on every purchase of an
ERP-linked shipment and fail closed when ERP cannot answer; standalone
shipments never touch the ERP. See karrio.server.core.erp_gate."""

import json
import requests
from unittest import mock
from types import SimpleNamespace

from django.core.cache import cache
from django.test import TestCase, override_settings
from django.utils.translation import gettext_lazy

from karrio.server.core import erp_gate, exceptions
from karrio.server.core.exceptions import APIException


def _shipment(metadata=None):
    shipment = mock.MagicMock()
    shipment.id = "shp_test123"
    shipment.metadata = metadata or {}
    return shipment


ERP_META = {"karrio_shipment": "KAR-SHIP-2026-00001", "sales_order": "SO-Shopify-00001"}


def _response(status_code=200, payload=None):
    response = mock.MagicMock()
    response.status_code = status_code
    response.json.return_value = payload or {}
    if status_code >= 400:
        response.raise_for_status.side_effect = requests.HTTPError(response=response)
    return response


def _reserved_response(_url, **kwargs):
    return _response(
        payload={
            "message": {
                "allowed": True,
                "reserved": True,
                "operation_id": kwargs["json"]["operation_id"],
            }
        }
    )


@override_settings(ERP_GATE_URL="https://erp.test", ERP_GATE_TOKEN="key:secret")
class TestLabelGate(TestCase):
    def test_standalone_shipment_never_calls_erp(self):
        with mock.patch.object(erp_gate.requests, "post") as post:
            erp_gate.assert_erp_label_allowed(_shipment())
        post.assert_not_called()

    def test_allowed_purchase_passes(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            side_effect=_reserved_response,
        ) as post:
            erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        _args, kwargs = post.call_args
        self.assertEqual(kwargs["json"]["karrio_shipment"], ERP_META["karrio_shipment"])
        self.assertEqual(kwargs["headers"]["Authorization"], "token key:secret")

    def test_refusal_surfaces_erp_reason(self):
        reason = "Order SO-Shopify-00001 is on_hold in Shopify — release it there before it may ship."
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(
                payload={"message": {"allowed": False, "reason": reason}}
            ),
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertEqual(caught.exception.status_code, 409)
        self.assertIn("on_hold", str(caught.exception.detail))

    def test_erp_unreachable_fails_closed(self):
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.ConnectionError("down")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertEqual(caught.exception.status_code, 424)

    def test_erp_http_error_fails_closed(self):
        with mock.patch.object(erp_gate.requests, "post", return_value=_response(500)):
            with self.assertRaises(APIException) as caught:
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertEqual(caught.exception.status_code, 424)

    def test_refusal_is_typed_so_sentry_can_drop_it(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(
                payload={"message": {"allowed": False, "reason": "held"}}
            ),
        ):
            with self.assertRaises(erp_gate.ERPRefusal):
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))

    def test_unreachable_is_not_a_refusal(self):
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.ConnectionError("down")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertNotIsInstance(caught.exception, erp_gate.ERPRefusal)

    @override_settings(ERP_GATE_CONNECT_TIMEOUT=3, ERP_GATE_TIMEOUT=45)
    def test_erp_calls_split_connect_and_read_timeouts(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            side_effect=_reserved_response,
        ) as post:
            erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertEqual(post.call_args.kwargs["timeout"], (3, 45))

    @override_settings(ERP_GATE_URL=None, ERP_GATE_TOKEN=None)
    def test_unconfigured_gate_fails_closed_for_linked_shipments(self):
        with self.assertRaises(APIException) as caught:
            erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertEqual(caught.exception.status_code, 424)

    def test_read_only_allow_without_reservation_fails_closed(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": {"allowed": True}}),
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))
        self.assertEqual(caught.exception.status_code, 424)

    def test_untrusted_caller_cannot_join_supplied_reservation(self):
        context = SimpleNamespace(headers={"X-Bamboi-Label-Operation": "stolen-id"})
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=_reserved_response
        ) as post:
            erp_gate.assert_erp_label_allowed(_shipment(ERP_META), context=context)
        self.assertFalse(post.call_args.kwargs["json"]["join_reservation"])
        self.assertNotEqual(post.call_args.kwargs["json"]["operation_id"], "stolen-id")

    @override_settings(
        ERP_INTEGRATION_USER_ID="integration-user", MULTI_ORGANIZATIONS=False
    )
    def test_integration_joins_existing_erp_purchase_reservation(self):
        context = SimpleNamespace(
            user=SimpleNamespace(id="integration-user"),
            token=SimpleNamespace(user_id="integration-user"),
            erp_label_operation_id="erp-operation",
            org=None,
        )
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=_reserved_response
        ) as post:
            erp_gate.assert_erp_label_allowed(_shipment(ERP_META), context=context)
        self.assertTrue(post.call_args.kwargs["json"]["join_reservation"])
        self.assertEqual(post.call_args.kwargs["json"]["operation_id"], "erp-operation")

    def test_mismatched_reservation_confirmation_fails_closed(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(
                payload={
                    "message": {
                        "allowed": True,
                        "reserved": True,
                        "operation_id": "wrong",
                    }
                }
            ),
        ):
            with self.assertRaises(APIException):
                erp_gate.assert_erp_label_allowed(_shipment(ERP_META))


@override_settings(ERP_GATE_URL="https://erp.test", ERP_GATE_TOKEN="key:secret")
class TestShipmentActionRelay(TestCase):
    def test_address_review_preserves_checked_structured_proposal(self):
        review = {
            "can_use_suggestion": True,
            "suggested_address": {"postal_code": "1000", "country_code": "BE"},
        }
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": review}),
        ) as post:
            result = erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "get_address_review"
            )
        self.assertTrue(result["can_use_suggestion"])
        self.assertEqual(result["suggested_address"], review["suggested_address"])
        self.assertEqual(
            post.call_args.kwargs["json"],
            {"karrio_shipment_id": "shp_test123", "action": "get_address_review"},
        )

    def test_address_review_cannot_select_another_orders_address(self):
        with self.assertRaises(APIException):
            erp_gate.run_erp_shipment_action(
                _shipment(ERP_META),
                "get_address_review",
                args={"address_name": "other"},
            )

    def test_unknown_action_is_rejected(self):
        with self.assertRaises(APIException) as caught:
            erp_gate.run_erp_shipment_action(_shipment(ERP_META), "delete")
        self.assertEqual(caught.exception.status_code, 400)

    def test_unlinked_shipment_is_rejected(self):
        with self.assertRaises(APIException) as caught:
            erp_gate.run_erp_shipment_action(_shipment(), "mark_picked")
        self.assertEqual(caught.exception.status_code, 409)

    def test_success_returns_erp_message(self):
        message = "Marked picked. Nothing has been reported to Shopify."
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": message}),
        ) as post:
            result = erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "mark_picked"
            )
        self.assertEqual(result, {"message": message})
        _args, kwargs = post.call_args
        self.assertEqual(
            kwargs["json"],
            {
                "karrio_shipment_id": "shp_test123",
                "action": "mark_picked",
            },
        )

    def test_a_dict_message_keeps_its_extra_keys_next_to_the_sentence(self):
        # confirm-address answers with the id of the draft the ERP rebuilt so
        # the dashboard can open it; the sentence stays a string for the toast.
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(
                payload={
                    "message": {
                        "message": "Confirmed. The label gate is open.",
                        "shipment_id": "shp_new",
                    }
                }
            ),
        ):
            result = erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "confirm_address", args={"reason": "called"}
            )

        self.assertEqual(
            result,
            {"message": "Confirmed. The label gate is open.", "shipment_id": "shp_new"},
        )

    def test_mark_shipped_is_relayed(self):
        message = "Marked shipped. The order is now In Transit."
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": message}),
        ) as post:
            result = erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "mark_shipped"
            )
        self.assertEqual(result, {"message": message})
        _args, kwargs = post.call_args
        self.assertEqual(
            kwargs["json"],
            {
                "karrio_shipment_id": "shp_test123",
                "action": "mark_shipped",
            },
        )

    def test_erp_refusal_surfaces_server_message(self):
        body = {
            "exception": "frappe.exceptions.ValidationError: held",
            "_server_messages": '["{\\"message\\": \\"Order <b>SO-1</b> is on_hold in Shopify.\\"}"]',
        }
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(417, payload=body)
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(_shipment(ERP_META), "mark_picked")
        self.assertEqual(caught.exception.status_code, 409)
        self.assertIn("SO-1 is on_hold", str(caught.exception.detail))

    def test_erp_unreachable_fails_closed(self):
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.Timeout("slow")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META), "mark_out_for_delivery"
                )
        self.assertEqual(caught.exception.status_code, 424)

    def test_read_timeout_says_the_action_may_have_landed(self):
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.ReadTimeout("slow")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(_shipment(ERP_META), "mark_picked")
        self.assertEqual(caught.exception.status_code, 424)
        self.assertEqual(caught.exception.code, "erp_gate_timeout")
        self.assertIn("may still have gone through", str(caught.exception.detail))
        self.assertNotIsInstance(caught.exception, erp_gate.ERPRefusal)

    def test_connect_timeout_is_still_unreachable(self):
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.ConnectTimeout("down")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(_shipment(ERP_META), "mark_picked")
        self.assertEqual(caught.exception.code, "erp_gate_unreachable")

    def test_erp_refusal_is_typed_so_sentry_can_drop_it(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(
                409, {"exception": "ValidationError: SO-1 is on_hold in Shopify"}
            ),
        ):
            with self.assertRaises(erp_gate.ERPRefusal) as caught:
                erp_gate.run_erp_shipment_action(_shipment(ERP_META), "mark_picked")
        self.assertEqual(caught.exception.status_code, 409)
        self.assertIn("SO-1 is on_hold", str(caught.exception.detail))

    def test_cancel_shipment_is_relayed(self):
        message = "Shipment cancelled."
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": message}),
        ) as post:
            result = erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "cancel_shipment"
            )
        self.assertEqual(result, {"message": message})
        _args, kwargs = post.call_args
        self.assertEqual(
            kwargs["json"],
            {
                "karrio_shipment_id": "shp_test123",
                "action": "cancel_shipment",
            },
        )

    def test_action_arguments_are_forwarded_to_frappe(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": "Outcome recorded."}),
        ) as post:
            erp_gate.run_erp_shipment_action(
                _shipment(ERP_META),
                "record_delivery_outcome",
                args={"outcome": "delivered", "note": "left with neighbour"},
            )
        _args, kwargs = post.call_args
        self.assertEqual(
            kwargs["json"],
            {
                "karrio_shipment_id": "shp_test123",
                "action": "record_delivery_outcome",
                # frappe.handler.run_doc_method splats this into kwargs.
                "args": {"outcome": "delivered", "note": "left with neighbour"},
            },
        )

    def test_optional_arguments_may_be_omitted(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": "Outcome recorded."}),
        ) as post:
            erp_gate.run_erp_shipment_action(
                _shipment(ERP_META),
                "record_delivery_outcome",
                args={"outcome": "refused"},
            )
        _args, kwargs = post.call_args
        self.assertEqual(kwargs["json"]["args"], {"outcome": "refused"})

    def test_unexpected_argument_is_rejected(self):
        with mock.patch.object(erp_gate.requests, "post") as post:
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META),
                    "record_delivery_outcome",
                    args={"outcome": "delivered", "docstatus": 2},
                )
        post.assert_not_called()
        self.assertEqual(caught.exception.status_code, 400)
        self.assertIn("docstatus", str(caught.exception.detail))

    def test_parameterless_action_accepts_no_arguments(self):
        with mock.patch.object(erp_gate.requests, "post") as post:
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META), "mark_picked", args={"outcome": "delivered"}
                )
        post.assert_not_called()
        self.assertEqual(caught.exception.status_code, 400)

    def test_undo_actions_are_whitelisted(self):
        for action in (
            "unmark_shipped",
            "unmark_out_for_delivery",
            "unmark_delivered",
            "undo_delivery_outcome",
            "confirm_address",
        ):
            with self.subTest(action=action):
                with mock.patch.object(
                    erp_gate.requests,
                    "post",
                    return_value=_response(payload={"message": "Done."}),
                ) as post:
                    result = erp_gate.run_erp_shipment_action(
                        _shipment(ERP_META), action
                    )
                self.assertEqual(result, {"message": "Done."})
                _args, kwargs = post.call_args
                expected = {
                    "karrio_shipment_id": "shp_test123",
                    "action": action,
                }
                if erp_gate.ERP_SHIPMENT_ACTIONS[action]:
                    # Argument-taking actions always carry an args object so
                    # Frappe stays on the kwargs path (see the relay).
                    expected["args"] = {}
                self.assertEqual(kwargs["json"], expected)

    def test_confirm_address_reason_names_the_dashboard_user(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": "Done."}),
        ) as post:
            erp_gate.run_erp_shipment_action(
                _shipment(ERP_META),
                "confirm_address",
                args={"reason": "Verified via Street View"},
                actor="operator@example.com",
            )
        _args, kwargs = post.call_args
        self.assertEqual(
            kwargs["json"]["args"],
            {
                "reason": "Verified via Street View "
                "(confirmed by operator@example.com via Karrio)"
            },
        )

    def test_confirmation_scope_is_relayed_read_only_without_arguments(self):
        self.assertEqual(erp_gate.ERP_SHIPMENT_ACTIONS["get_confirmation_scope"], ())
        scope = {"also_releases": [{"sales_order": "SO-2", "order_number": "#2"}]}
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": scope}),
        ) as post:
            result = erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "get_confirmation_scope", actor="op@example.com"
            )
        self.assertEqual(result["also_releases"], scope["also_releases"])
        self.assertEqual(
            post.call_args[1]["json"],
            {"karrio_shipment_id": "shp_test123", "action": "get_confirmation_scope"},
        )

    def test_empty_reason_is_not_filled_by_the_actor_stamp(self):
        # The ERP refuses an empty reason; the stamp must not become one.
        self.assertEqual(
            erp_gate.attribute_dashboard_actor(
                "confirm_address", {"reason": "  "}, "operator@example.com"
            ),
            {"reason": "  "},
        )

    def test_actor_is_not_added_to_other_actions_or_without_a_user(self):
        args = {"outcome": "delivered", "note": "left at door"}
        self.assertEqual(
            erp_gate.attribute_dashboard_actor(
                "record_delivery_outcome", args, "operator@example.com"
            ),
            args,
        )
        self.assertEqual(
            erp_gate.attribute_dashboard_actor(
                "confirm_address", {"reason": "Verified via Kadaster/BAG"}, None
            ),
            {"reason": "Verified via Kadaster/BAG"},
        )

    def test_dashboard_spellings_resolve_to_whitelisted_actions(self):
        """The route translates kebab-case; every dashboard spelling must land
        on a whitelisted snake_case action."""
        for spelling in (
            "unmark-shipped",
            "unmark-out-for-delivery",
            "mark-delivered",
            "unmark-delivered",
            "undo-delivery-outcome",
        ):
            with self.subTest(spelling=spelling):
                self.assertIn(spelling.replace("-", "_"), erp_gate.ERP_SHIPMENT_ACTIONS)

    def test_undo_actions_accept_no_arguments(self):
        for action in (
            "unmark_shipped",
            "unmark_out_for_delivery",
            "unmark_delivered",
            "undo_delivery_outcome",
            "confirm_address",
        ):
            with self.subTest(action=action):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_shipment_action(
                            _shipment(ERP_META), action, args={"note": "x"}
                        )
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)

    def test_non_object_arguments_are_rejected(self):
        with mock.patch.object(erp_gate.requests, "post") as post:
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META), "record_delivery_outcome", args=["delivered"]
                )
        post.assert_not_called()
        self.assertEqual(caught.exception.status_code, 400)


class TestDashboardUserName(TestCase):
    """Karrio keeps and passes on a person's name, never the e-mail address:
    whatever names a user in an event lands in the event log and every
    webhook delivery (decision 2026-12-10, CU-1248uf4cnuw)."""

    def _user(self, email="rico@bamboi.eu", full_name=""):
        return SimpleNamespace(email=email, full_name=full_name)

    def test_the_display_name_is_used_when_set(self):
        self.assertEqual(
            erp_gate.dashboard_user_name(self._user(full_name="  Rico ")), "Rico"
        )

    def test_without_a_display_name_the_part_before_the_at_is_used(self):
        self.assertEqual(erp_gate.dashboard_user_name(self._user()), "rico")

    def test_a_display_name_that_is_an_address_is_cut_at_the_at(self):
        self.assertEqual(
            erp_gate.dashboard_user_name(self._user(full_name="rico@bamboi.eu")),
            "rico",
        )

    def test_no_user_or_no_address_gives_no_name(self):
        self.assertIsNone(erp_gate.dashboard_user_name(None))
        self.assertIsNone(erp_gate.dashboard_user_name(self._user(email="")))
        self.assertIsNone(erp_gate.dashboard_user_name(SimpleNamespace()))


@override_settings(ERP_GATE_URL="https://erp.test", ERP_GATE_TOKEN="key:secret")
class TestFeaturesRelay(TestCase):
    def setUp(self):
        cache.delete_many(
            [erp_gate.FEATURES_CACHE_KEY, erp_gate.FEATURES_LAST_KNOWN_CACHE_KEY]
        )

    def test_list_unwraps_frappe_message(self):
        payload = {"message": {"features": [{"key": "auto_labels", "enabled": True}]}}
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=payload)
        ) as post:
            result = erp_gate.run_erp_features_list()
        self.assertEqual(
            result, {"features": [{"key": "auto_labels", "enabled": True}]}
        )
        args, kwargs = post.call_args
        self.assertTrue(args[0].endswith(erp_gate.FEATURES_LIST_PATH))
        self.assertEqual(kwargs["headers"]["Authorization"], "token key:secret")

    def test_set_relays_key_and_enabled(self):
        payload = {"message": {"key": "auto_labels", "enabled": False}}
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=payload)
        ) as post:
            result = erp_gate.run_erp_features_set("auto_labels", False)
        self.assertEqual(result, {"key": "auto_labels", "enabled": False})
        args, kwargs = post.call_args
        self.assertTrue(args[0].endswith(erp_gate.FEATURES_SET_PATH))
        self.assertEqual(kwargs["json"], {"key": "auto_labels", "enabled": False})

    def test_malformed_payload_never_reaches_erp(self):
        for key, enabled in (
            (None, True),
            ("", True),
            (5, True),
            ("auto_labels", "yes"),
            ("auto_labels", None),
        ):
            with self.subTest(key=key, enabled=enabled):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_features_set(key, enabled)
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)

    def test_unknown_key_surfaces_erp_refusal(self):
        body = {
            "exception": "frappe.exceptions.ValidationError: unknown flag",
            "_server_messages": '["{\\"message\\": \\"Unknown feature flag <b>no_such_flag</b>.\\"}"]',
        }
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(417, payload=body)
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_features_set("no_such_flag", True)
        self.assertEqual(caught.exception.status_code, 409)
        self.assertIn("Unknown feature flag no_such_flag", str(caught.exception.detail))

    def test_list_erp_error_surfaces_as_conflict(self):
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(500, payload={})
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_features_list()
        self.assertEqual(caught.exception.status_code, 409)

    def test_unreachable_fails_closed(self):
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.ConnectionError("down")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_features_list()
        self.assertEqual(caught.exception.status_code, 424)
        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.Timeout("slow")
        ):
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_features_set("auto_labels", True)
        self.assertEqual(caught.exception.status_code, 424)

    @override_settings(ERP_GATE_URL=None, ERP_GATE_TOKEN=None)
    def test_unconfigured_fails_closed(self):
        with self.assertRaises(APIException) as caught:
            erp_gate.run_erp_features_list()
        self.assertEqual(caught.exception.status_code, 424)
        with self.assertRaises(APIException) as caught:
            erp_gate.run_erp_features_set("auto_labels", True)
        self.assertEqual(caught.exception.status_code, 424)

    def test_list_is_served_from_cache_with_a_short_read_timeout(self):
        payload = {"message": {"features": [{"key": "auto_labels", "enabled": True}]}}
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=payload)
        ) as post:
            first = erp_gate.run_erp_features_list()
            second = erp_gate.run_erp_features_list()
        self.assertEqual(first, second)
        self.assertEqual(post.call_count, 1)
        _args, kwargs = post.call_args
        self.assertEqual(kwargs["timeout"], (5, 3))

    def test_list_falls_back_to_last_known_value_when_erp_is_slow(self):
        payload = {"message": {"features": [{"key": "auto_labels", "enabled": True}]}}
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=payload)
        ):
            known = erp_gate.run_erp_features_list()
        cache.delete(erp_gate.FEATURES_CACHE_KEY)

        with mock.patch.object(
            erp_gate.requests, "post", side_effect=requests.ReadTimeout("slow")
        ) as post, mock.patch.object(erp_gate.logger, "warning") as warning:
            result = erp_gate.run_erp_features_list()
        self.assertEqual(result, known)
        self.assertEqual(post.call_count, 1)
        self.assertTrue(
            any("last known" in str(call.args[0]) for call in warning.call_args_list)
        )

    @override_settings(ERP_GATE_URL=None, ERP_GATE_TOKEN=None)
    def test_last_known_value_never_masks_a_missing_configuration(self):
        cache.set(erp_gate.FEATURES_LAST_KNOWN_CACHE_KEY, {"features": []}, 60)
        with self.assertRaises(APIException) as caught:
            erp_gate.run_erp_features_list()
        self.assertEqual(caught.exception.status_code, 424)

    def test_toggle_drops_the_cached_list_and_patches_the_last_known_one(self):
        listing = {"message": {"features": [{"key": "auto_labels", "enabled": True}]}}
        toggled = {"message": {"key": "auto_labels", "enabled": False}}
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=listing)
        ):
            erp_gate.run_erp_features_list()
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=toggled)
        ):
            erp_gate.run_erp_features_set("auto_labels", False)

        self.assertIsNone(cache.get(erp_gate.FEATURES_CACHE_KEY))
        self.assertEqual(
            cache.get(erp_gate.FEATURES_LAST_KNOWN_CACHE_KEY),
            {"features": [{"key": "auto_labels", "enabled": False}]},
        )
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload=listing)
        ) as post:
            erp_gate.run_erp_features_list()
        self.assertEqual(post.call_count, 1)


@override_settings(ERP_GATE_URL="https://erp.test", ERP_GATE_TOKEN="key:secret")
class TestPrintBatchRelay(TestCase):
    """Pick & Print's print batches: the relay carries open / release /
    retry to the ERP's printing module and hands its answer back verbatim."""

    def test_open_sends_the_ids_in_print_order_and_returns_the_answer(self):
        answer = {
            "enabled": True,
            "batch": "KPB-2026-00001",
            "held": ["shp_b", "shp_a"],
            "unknown": ["shp_c"],
        }
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": answer}),
        ) as post:
            result = erp_gate.run_erp_print_batch_open(["shp_b", "shp_a", "shp_c"])
        self.assertEqual(result, answer)
        args, kwargs = post.call_args
        self.assertEqual(args[0], "https://erp.test" + erp_gate.PRINT_BATCH_OPEN_PATH)
        self.assertEqual(kwargs["json"], {"karrio_ids": ["shp_b", "shp_a", "shp_c"]})
        self.assertEqual(kwargs["headers"]["Authorization"], "token key:secret")
        self.assertEqual(kwargs["timeout"], (5, 30))

    def test_open_without_prestage_sends_exactly_the_old_payload(self):
        # A row that is not pre-staged must reach the ERP byte for byte as
        # before the option existed — an old ERP and the normal Print path
        # see nothing new.
        for kwargs in (
            {},
            {"prestaged": False},
            {"prestaged": False, "row_label": "BAM-01"},
        ):
            with self.subTest(kwargs=kwargs):
                with mock.patch.object(
                    erp_gate.requests,
                    "post",
                    return_value=_response(payload={"message": {}}),
                ) as post:
                    erp_gate.run_erp_print_batch_open(["shp_b", "shp_a"], **kwargs)
                self.assertEqual(
                    json.dumps(post.call_args[1]["json"]),
                    json.dumps({"karrio_ids": ["shp_b", "shp_a"]}),
                )

    def test_open_pre_staged_asks_for_it_and_names_the_row(self):
        answer = {
            "enabled": True,
            "batch": "KPB-2026-00012",
            "held": ["shp_b", "shp_a"],
            "unknown": [],
            "prestaged": True,
        }
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": answer}),
        ) as post:
            result = erp_gate.run_erp_print_batch_open(
                ["shp_b", "shp_a"], prestaged=True, row_label="  BAM-01 "
            )
        self.assertEqual(result, answer)
        args, kwargs = post.call_args
        self.assertEqual(args[0], "https://erp.test" + erp_gate.PRINT_BATCH_OPEN_PATH)
        self.assertEqual(
            kwargs["json"],
            {
                "karrio_ids": ["shp_b", "shp_a"],
                "prestaged": True,
                "row_label": "BAM-01",
            },
        )

    def test_open_pre_staged_without_a_row_label_sends_none(self):
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload={"message": {}})
        ) as post:
            erp_gate.run_erp_print_batch_open(["shp_a"], prestaged=True)
        self.assertEqual(
            post.call_args[1]["json"],
            {"karrio_ids": ["shp_a"], "prestaged": True, "row_label": None},
        )

    def test_malformed_prestage_options_never_reach_erp(self):
        for kwargs in (
            {"prestaged": "true"},
            {"prestaged": 1},
            {"prestaged": None},
            {"prestaged": True, "row_label": 5},
            {"prestaged": True, "row_label": ["BAM-01"]},
            {
                "prestaged": True,
                "row_label": "x" * (erp_gate.PRINT_BATCH_ROW_LABEL_MAX_LENGTH + 1),
            },
        ):
            with self.subTest(kwargs=repr(kwargs)[:60]):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_print_batch_open(["shp_a"], **kwargs)
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(caught.exception.code, "erp_print_batch_invalid")

    def test_the_longest_row_label_passes(self):
        label = "x" * erp_gate.PRINT_BATCH_ROW_LABEL_MAX_LENGTH
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload={"message": {}})
        ) as post:
            erp_gate.run_erp_print_batch_open(
                ["shp_a"], prestaged=True, row_label=label
            )
        self.assertEqual(post.call_args[1]["json"]["row_label"], label)

    def test_status_names_the_batches_in_order_and_returns_the_answer(self):
        answer = {
            "batches": [
                {"batch": "KPB-2026-00012", "status": "Open", "prestaged": True},
                {"batch": "KPB-2026-00011", "status": "Unknown"},
            ]
        }
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": answer}),
        ) as post:
            result = erp_gate.run_erp_print_batch_status(
                ["KPB-2026-00012", " KPB-2026-00011 "]
            )
        self.assertEqual(result, answer)
        args, kwargs = post.call_args
        self.assertEqual(args[0], "https://erp.test" + erp_gate.PRINT_BATCH_STATUS_PATH)
        self.assertEqual(
            kwargs["json"], {"batches": ["KPB-2026-00012", "KPB-2026-00011"]}
        )
        self.assertEqual(kwargs["headers"]["Authorization"], "token key:secret")
        # A poll on the dashboard's read path: it may not hold one of the
        # API's two request slots for the full 30 s read budget.
        self.assertEqual(kwargs["timeout"], (5, 3))

    def test_status_without_names_asks_for_the_recent_pre_staged_batches(self):
        for names in (None, []):
            with self.subTest(names=names):
                with mock.patch.object(
                    erp_gate.requests,
                    "post",
                    return_value=_response(payload={"message": {"batches": []}}),
                ) as post:
                    result = erp_gate.run_erp_print_batch_status(names)
                self.assertEqual(result, {"batches": []})
                self.assertEqual(post.call_args[1]["json"], {"batches": None})
                # Asked once when the popup opens, not polled: the full read
                # budget, so a slow ERP does not read as "nothing pre-staged".
                self.assertEqual(post.call_args[1]["timeout"], (5, 30))

    def test_a_non_object_status_answer_reads_as_no_batches(self):
        for message in (None, [], "Open"):
            with self.subTest(message=message):
                with mock.patch.object(
                    erp_gate.requests,
                    "post",
                    return_value=_response(payload={"message": message}),
                ):
                    self.assertEqual(
                        erp_gate.run_erp_print_batch_status(["KPB-2026-00001"]),
                        {"batches": []},
                    )

    def test_malformed_status_names_never_reach_erp(self):
        for names in (
            "KPB-2026-00001",
            {"batch": "KPB-2026-00001"},
            [""],
            ["   "],
            [None],
            [5],
            ["x" * (erp_gate.PRINT_BATCH_NAME_MAX_LENGTH + 1)],
            [
                f"KPB-2026-{index:05d}"
                for index in range(erp_gate.PRINT_BATCH_STATUS_MAX_NAMES + 1)
            ],
        ):
            with self.subTest(names=repr(names)[:40]):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_print_batch_status(names)
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(caught.exception.code, "erp_print_batch_invalid")

    def test_the_largest_status_request_passes(self):
        names = [
            f"KPB-2026-{index:05d}"
            for index in range(erp_gate.PRINT_BATCH_STATUS_MAX_NAMES)
        ]
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload={"message": {}})
        ) as post:
            erp_gate.run_erp_print_batch_status(names)
        self.assertEqual(post.call_args[1]["json"]["batches"], names)

    def test_status_refusal_surfaces_as_conflict(self):
        body = {
            "exception": "frappe.exceptions.ValidationError: bad batches",
            "_server_messages": '["{\\"message\\": \\"Expected a list of print batch names.\\"}"]',
        }
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(417, payload=body)
        ):
            with self.assertRaises(erp_gate.ERPRefusal) as caught:
                erp_gate.run_erp_print_batch_status(["KPB-2026-00001"])
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(
            str(caught.exception.detail), "Expected a list of print batch names."
        )

    def test_open_while_the_flag_is_off_hands_back_no_batch(self):
        answer = {"enabled": False, "batch": None, "held": [], "unknown": []}
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": answer}),
        ):
            result = erp_gate.run_erp_print_batch_open(["shp_a"])
        self.assertEqual(result, answer)

    def test_a_non_object_answer_reads_as_no_batch(self):
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload={"message": None})
        ):
            self.assertEqual(erp_gate.run_erp_print_batch_open(["shp_a"]), {})

    def test_release_relays_the_batch_and_its_failed_purchases(self):
        answer = {"batch": "KPB-2026-00001", "status": "Queued"}
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": answer}),
        ) as post:
            result = erp_gate.run_erp_print_batch_release("KPB-2026-00001", ["shp_c"])
        self.assertEqual(result, answer)
        args, kwargs = post.call_args
        self.assertTrue(args[0].endswith(erp_gate.PRINT_BATCH_RELEASE_PATH))
        self.assertEqual(
            kwargs["json"], {"batch": "KPB-2026-00001", "failed_ids": ["shp_c"]}
        )

    def test_release_relays_the_purchases_never_attempted_apart(self):
        # A pre-staged row's Print: the never-attempted ids ride along in
        # failed_ids as always (an ERP that predates the key still stops
        # waiting for them) and once more in their own list.
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": {"status": "Queued"}}),
        ) as post:
            erp_gate.run_erp_print_batch_release(
                "KPB-2026-00001",
                ["shp_c", "shp_d"],
                not_attempted_ids=["shp_d"],
            )
        self.assertEqual(
            post.call_args[1]["json"],
            {
                "batch": "KPB-2026-00001",
                "failed_ids": ["shp_c", "shp_d"],
                "not_attempted_ids": ["shp_d"],
            },
        )

    def test_malformed_not_attempted_ids_never_reach_erp(self):
        for not_attempted_ids in ("shp_a", [""], ["shp_a", 5]):
            with self.subTest(not_attempted_ids=not_attempted_ids):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_print_batch_release(
                            "KPB-2026-00001",
                            ["shp_a"],
                            not_attempted_ids=not_attempted_ids,
                        )
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)

    def test_release_without_failures_sends_an_empty_list(self):
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": {"status": "Queued"}}),
        ) as post:
            erp_gate.run_erp_print_batch_release("KPB-2026-00001", [])
        self.assertEqual(post.call_args[1]["json"]["failed_ids"], [])

    def test_retry_relays_the_batch(self):
        answer = {"batch": "KPB-2026-00001", "status": "Queued"}
        with mock.patch.object(
            erp_gate.requests,
            "post",
            return_value=_response(payload={"message": answer}),
        ) as post:
            result = erp_gate.run_erp_print_batch_retry("KPB-2026-00001")
        self.assertEqual(result, answer)
        args, kwargs = post.call_args
        self.assertTrue(args[0].endswith(erp_gate.PRINT_BATCH_RETRY_PATH))
        self.assertEqual(kwargs["json"], {"batch": "KPB-2026-00001"})

    def test_retry_refusal_surfaces_the_erp_sentence(self):
        body = {
            "exception": "frappe.exceptions.ValidationError: job still alive",
            "_server_messages": '["{\\"message\\": \\"The previous print job is still <b>queued</b> at PrintNode.\\"}"]',
        }
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(417, payload=body)
        ):
            with self.assertRaises(erp_gate.ERPRefusal) as caught:
                erp_gate.run_erp_print_batch_retry("KPB-2026-00001")
        self.assertEqual(caught.exception.status_code, 409)
        self.assertEqual(
            str(caught.exception.detail),
            "The previous print job is still queued at PrintNode.",
        )

    def test_malformed_ids_never_reach_erp(self):
        for ids in (
            None,
            "shp_a",
            [],
            [""],
            ["  "],
            ["shp_a", 5],
            ["shp_a", None],
            [f"shp_{index}" for index in range(erp_gate.PRINT_BATCH_MAX_SHIPMENTS + 1)],
        ):
            with self.subTest(ids=repr(ids)[:40]):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_print_batch_open(ids)
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)

    def test_malformed_release_never_reaches_erp(self):
        for name, failed_ids in (
            ("", []),
            ("   ", []),
            (None, []),
            ("x" * (erp_gate.PRINT_BATCH_NAME_MAX_LENGTH + 1), []),
            ("KPB-2026-00001", None),
            ("KPB-2026-00001", "shp_a"),
            ("KPB-2026-00001", [""]),
        ):
            with self.subTest(name=name, failed_ids=failed_ids):
                with mock.patch.object(erp_gate.requests, "post") as post:
                    with self.assertRaises(APIException) as caught:
                        erp_gate.run_erp_print_batch_release(name, failed_ids)
                post.assert_not_called()
                self.assertEqual(caught.exception.status_code, 400)

    def test_the_largest_allowed_row_passes(self):
        ids = [f"shp_{index}" for index in range(erp_gate.PRINT_BATCH_MAX_SHIPMENTS)]
        with mock.patch.object(
            erp_gate.requests, "post", return_value=_response(payload={"message": {}})
        ) as post:
            erp_gate.run_erp_print_batch_open(ids)
        self.assertEqual(post.call_args[1]["json"]["karrio_ids"], ids)

    def test_unreachable_fails_closed(self):
        calls = (
            lambda: erp_gate.run_erp_print_batch_open(["shp_a"]),
            lambda: erp_gate.run_erp_print_batch_release("KPB-2026-00001", []),
            lambda: erp_gate.run_erp_print_batch_retry("KPB-2026-00001"),
            lambda: erp_gate.run_erp_print_batch_status(["KPB-2026-00001"]),
        )
        for index, call in enumerate(calls):
            with self.subTest(call=index):
                with mock.patch.object(
                    erp_gate.requests, "post", side_effect=requests.ReadTimeout("slow")
                ):
                    with self.assertRaises(APIException) as caught:
                        call()
                self.assertEqual(caught.exception.status_code, 424)
                self.assertEqual(caught.exception.code, "erp_gate_unreachable")

    @override_settings(ERP_GATE_URL=None, ERP_GATE_TOKEN=None)
    def test_unconfigured_fails_closed(self):
        with mock.patch.object(erp_gate.requests, "post") as post:
            with self.assertRaises(APIException) as caught:
                erp_gate.run_erp_print_batch_open(["shp_a"])
        post.assert_not_called()
        self.assertEqual(caught.exception.status_code, 424)
        self.assertEqual(caught.exception.code, "erp_gate_unconfigured")


@override_settings(ERP_GATE_URL="https://erp.test", ERP_GATE_TOKEN="key:secret")
class TestRefusalDetailIsSerializable(TestCase):
    """Regression: every erp_gate refusal must carry a plain ``str`` detail.

    ``gettext_lazy`` returns a proxy that is not a ``str``, so the exception
    handler files it under ``details`` instead of ``message`` and
    ``lib.to_dict`` serializes it as ``{"_args": [...], "_kw": {}}``. That
    object reached the API log and the dashboard rendered it as a React
    child, blanking the page with "Something went wrong!".
    """

    def setUp(self):
        cache.delete_many(
            [erp_gate.FEATURES_CACHE_KEY, erp_gate.FEATURES_LAST_KNOWN_CACHE_KEY]
        )

    def _refusals(self):
        """Every APIException erp_gate can raise, paired with a label."""
        refusals = []

        def collect(label, call):
            try:
                call()
            except APIException as error:
                refusals.append((label, error))
            else:  # pragma: no cover - the calls below always raise
                self.fail(f"{label} did not raise")

        collect(
            "label gate blocked",
            lambda: self._with_post(
                mock.MagicMock(
                    return_value=_response(payload={"message": {"allowed": False}})
                ),
                lambda: erp_gate.assert_erp_label_allowed(_shipment(ERP_META)),
            ),
        )
        collect(
            "label gate unreachable",
            lambda: self._with_post(
                mock.MagicMock(side_effect=requests.ConnectionError("down")),
                lambda: erp_gate.assert_erp_label_allowed(_shipment(ERP_META)),
            ),
        )
        collect(
            "action unknown",
            lambda: erp_gate.run_erp_shipment_action(_shipment(ERP_META), "delete"),
        )
        collect(
            "action unlinked",
            lambda: erp_gate.run_erp_shipment_action(_shipment(), "mark_picked"),
        )
        collect(
            "action invalid args",
            lambda: erp_gate.run_erp_shipment_action(
                _shipment(ERP_META), "mark_picked", args={"outcome": "delivered"}
            ),
        )
        collect(
            "action refused without a server message",
            lambda: self._with_post(
                mock.MagicMock(return_value=_response(417, payload={})),
                lambda: erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META), "mark_picked"
                ),
            ),
        )
        collect(
            "action unreachable",
            lambda: self._with_post(
                mock.MagicMock(side_effect=requests.Timeout("slow")),
                lambda: erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META), "mark_picked"
                ),
            ),
        )

        collect(
            "feature payload invalid",
            lambda: erp_gate.run_erp_features_set("auto_labels", "yes"),
        )
        collect(
            "feature refused without a server message",
            lambda: self._with_post(
                mock.MagicMock(return_value=_response(417, payload={})),
                lambda: erp_gate.run_erp_features_set("auto_labels", True),
            ),
        )
        collect(
            "features unreachable",
            lambda: self._with_post(
                mock.MagicMock(side_effect=requests.Timeout("slow")),
                lambda: erp_gate.run_erp_features_list(),
            ),
        )
        collect(
            "print batch payload invalid",
            lambda: erp_gate.run_erp_print_batch_open([]),
        )
        collect(
            "print batch name invalid",
            lambda: erp_gate.run_erp_print_batch_retry(""),
        )
        collect(
            "print batch prestage option invalid",
            lambda: erp_gate.run_erp_print_batch_open(["shp_a"], prestaged="yes"),
        )
        collect(
            "print batch status names invalid",
            lambda: erp_gate.run_erp_print_batch_status([""]),
        )
        collect(
            "print batch retry refused without a server message",
            lambda: self._with_post(
                mock.MagicMock(return_value=_response(417, payload={})),
                lambda: erp_gate.run_erp_print_batch_retry("KPB-2026-00001"),
            ),
        )

        with override_settings(ERP_GATE_URL=None, ERP_GATE_TOKEN=None):
            collect(
                "label gate unconfigured",
                lambda: erp_gate.assert_erp_label_allowed(_shipment(ERP_META)),
            )
            collect(
                "action unconfigured",
                lambda: erp_gate.run_erp_shipment_action(
                    _shipment(ERP_META), "mark_picked"
                ),
            )
            collect(
                "features unconfigured",
                lambda: erp_gate.run_erp_features_list(),
            )

        return refusals

    @staticmethod
    def _with_post(post, call):
        with mock.patch.object(erp_gate.requests, "post", post):
            return call()

    def test_every_refusal_detail_is_a_plain_string(self):
        for label, error in self._refusals():
            with self.subTest(refusal=label):
                self.assertIsInstance(error.detail, str)

    def test_every_refusal_serializes_as_text_not_as_a_lazy_proxy(self):
        for label, error in self._refusals():
            with self.subTest(refusal=label):
                response = exceptions.custom_exception_handler(error, {})
                payload = json.dumps(response.data)
                self.assertNotIn('"_args"', payload)
                self.assertNotIn('"_kw"', payload)
                message = response.data["errors"][0]["message"]
                self.assertIsInstance(message, str)
                self.assertTrue(message)
                # A non-str detail would land here instead of in ``message``.
                self.assertIsNone(response.data["errors"][0].get("details"))

    def test_a_lazy_detail_would_still_break_serialization(self):
        """Guards the two assertions above against becoming vacuous."""
        lazy = gettext_lazy("ERP refused the action.")
        response = exceptions.custom_exception_handler(
            APIException(lazy, code="erp_action_refused", status_code=409), {}
        )
        self.assertIn('"_args"', json.dumps(response.data))
