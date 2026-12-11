import json
from unittest.mock import ANY, patch
from django.urls import reverse
from rest_framework import status
from karrio.core.models import (
    RateDetails,
    ChargeDetails,
    ShipmentDetails,
    ConfirmationDetails,
    ReturnShipment,
    Documents,
    ShippingDocument,
)
from karrio.server.core.tests import APITestCase
from karrio.server.core.utils import create_carrier_snapshot
from karrio.server.manager.serializers import Shipment
import karrio.server.manager.models as models
import karrio.server.providers.models as providers


class TestShipmentFixture(APITestCase):
    def setUp(self) -> None:
        super().setUp()

        # Shipper and recipient as dict data for JSON fields (use proper JSON-generated ID format)
        self.shipper_data = {
            "id": "adr_111122223333",
            "postal_code": "E1C4Z8",
            "city": "Moncton",
            "federal_tax_id": None,
            "state_tax_id": None,
            "person_name": "John Poop",
            "company_name": "A corp.",
            "country_code": "CA",
            "email": None,
            "phone_number": "514 000 0000",
            "state_code": "NB",
            "street_number": None,
            "residential": False,
            "address_line1": "125 Church St",
            "address_line2": None,
            "validate_location": False,
            "validation": None,
        }
        self.recipient_data = {
            "id": "adr_444455556666",
            "postal_code": "V6M2V9",
            "city": "Vancouver",
            "federal_tax_id": None,
            "state_tax_id": None,
            "person_name": "Jane Doe",
            "company_name": "B corp.",
            "country_code": "CA",
            "email": None,
            "phone_number": "514 000 9999",
            "state_code": "BC",
            "street_number": None,
            "residential": False,
            "address_line1": "5840 Oak St",
            "address_line2": None,
            "validate_location": False,
            "validation": None,
        }
        self.parcel_data = {
            "id": "pcl_777788889999",
            "weight": 1.0,
            "weight_unit": "KG",
            "width": None,
            "height": None,
            "length": None,
            "dimension_unit": None,
            "packaging_type": None,
            "package_preset": "canadapost_corrugated_small_box",
            "description": None,
            "content": None,
            "is_document": False,
            "freight_class": None,
            "reference_number": None,
            "items": [],
            "options": {},
            "meta": {},
        }
        self.shipment: models.Shipment = models.Shipment.objects.create(
            shipper=self.shipper_data,
            recipient=self.recipient_data,
            parcels=[self.parcel_data],
            created_by=self.user,
            test_mode=True,
            payment={"currency": "CAD", "paid_by": "sender"},
        )


class TestShipments(APITestCase):
    def test_create_shipment(self):
        url = reverse("karrio.server.manager:shipment-list")
        data = SHIPMENT_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertDictEqual(response_data, SHIPMENT_RESPONSE)


class TestShipmentListPagination(TestShipmentFixture):
    def test_limit_slices_the_queryset_before_serializing(self):
        models.Shipment.objects.create(
            shipper=self.shipper_data,
            recipient=self.recipient_data,
            parcels=[self.parcel_data],
            created_by=self.user,
            test_mode=True,
            payment={"currency": "CAD", "paid_by": "sender"},
        )
        url = reverse("karrio.server.manager:shipment-list")

        with patch(
            "karrio.server.manager.views.shipments.Shipment", wraps=Shipment
        ) as serializer:
            response = self.client.get(f"{url}?limit=1")
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response_data["count"], 2)
        self.assertEqual(len(response_data["results"]), 1)
        self.assertIsNotNone(response_data["next"])
        self.assertIsNone(response_data["previous"])
        # The serializer only ever sees the page, never the whole table.
        (page,), _kwargs = serializer.call_args
        self.assertEqual(len(list(page)), 1)

    def test_limit_is_capped_at_200(self):
        from karrio.server.manager.views.shipments import ShipmentList

        paginator = ShipmentList.pagination_class()
        request = type("Req", (), {"query_params": {"limit": "5000"}})()

        self.assertEqual(paginator.get_limit(request), 200)


class TestShipmentDetails(TestShipmentFixture):
    def test_update_shipment_options(self):
        url = reverse(
            "karrio.server.manager:shipment-details",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_OPTIONS

        response = self.client.put(url, data)
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertDictEqual(
            response_data.get("options"), SHIPMENT_OPTIONS.get("options")
        )

    def test_shipment_rates(self):
        url = reverse(
            "karrio.server.manager:shipment-rates", kwargs=dict(pk=self.shipment.pk)
        )

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, {})
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertDictEqual(dict(rates=response_data["rates"]), SHIPMENT_RATES)


class TestShipmentPurchase(TestShipmentFixture):
    def setUp(self) -> None:
        super().setUp()
        carrier = providers.CarrierConnection.objects.get(carrier_id="canadapost")
        self.shipment.rates = [
            {
                "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
                "carrier_id": "canadapost",
                "carrier_name": "canadapost",
                "currency": "CAD",
                "estimated_delivery": None,
                "extra_charges": [
                    {"amount": 101.83, "currency": "CAD", "name": "Base charge"},
                    {"amount": 2.7, "currency": "CAD", "name": "Fuel surcharge"},
                    {"amount": -11.74, "currency": "CAD", "name": "SMB Savings"},
                    {"amount": -9.04, "currency": "CAD", "name": "Discount"},
                    {"amount": 13.92, "currency": "CAD", "name": "Duties and taxes"},
                ],
                "service": "canadapost_priority",
                "total_charge": 106.71,
                "transit_days": 2,
                "test_mode": True,
                "meta": {
                    "rate_provider": "canadapost",
                    "service_name": "CANADAPOST PRIORITY",
                    "carrier_connection_id": carrier.pk,
                },
            }
        ]
        self.shipment.save()

    def test_purchase_shipment(self):
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_PURCHASE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

            self.assertEqual(response.status_code, status.HTTP_200_OK)
            self.assertDictEqual(response_data, PURCHASED_SHIPMENT)

        # Assert a tracker is created for the newly purchased shipment
        self.assertTrue(
            models.Tracking.objects.filter(
                tracking_number=PURCHASED_SHIPMENT["tracking_number"]
            ).exists()
        )

    def test_cancel_shipment(self):
        url = reverse(
            "karrio.server.manager:shipment-cancel",
            kwargs=dict(pk=self.shipment.pk),
        )

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            response = self.client.post(url)
            response_data = json.loads(response.content)

            mock.assert_not_called()
            self.assertEqual(response.status_code, status.HTTP_200_OK)
            self.assertDictEqual(response_data, CANCEL_RESPONSE)

    def test_cancel_purchased_shipment(self):
        url = reverse(
            "karrio.server.manager:shipment-cancel",
            kwargs=dict(pk=self.shipment.pk),
        )
        self.shipment.status = "created"
        self.shipment.shipment_identifier = "123456789012"
        # Set selected_rate and carrier snapshot
        self.shipment.selected_rate = {
            **self.shipment.rates[0],
        }
        self.shipment.carrier = create_carrier_snapshot(self.carrier)
        self.shipment.save()

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_CANCEL_VALUE
            response = self.client.post(url)
            response_data = json.loads(response.content)

            self.assertEqual(response.status_code, status.HTTP_200_OK)
            self.assertDictEqual(response_data, CANCEL_PURCHASED_RESPONSE)

        self.assertFalse(
            models.Tracking.objects.filter(
                tracking_number=self.shipment.tracking_number,
            ).exists()
        )

    def test_purchase_shipment_with_has_alternative_services(self):
        """
        Test that when has_alternative_services is enabled and service is requested
        but not in rates, the purchase proceeds by delegating service resolution to the carrier.
        """
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        self.shipment.options = {"has_alternative_services": True}
        self.shipment.save()
        data = {"service": "canadapost_expedited_parcel"}

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

        self.assertResponseNoErrors(response)  # type: ignore
        self.assertDictEqual(
            dict(status=response_data["status"], service=response_data["service"]),
            dict(status="created", service="canadapost_expedited_parcel"),
        )


class TestSingleCallLabelPurchase(APITestCase):
    """Test single call label purchase via POST to shipment-list with a service specified."""

    def test_single_call_label_purchase(self):
        """
        Test that when a shipment is created with a service specified,
        the label is purchased in a single call after fetching rates.
        """
        url = reverse("karrio.server.manager:shipment-list")
        data = SINGLE_CALL_LABEL_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.side_effect = [RETURNED_RATES_VALUE, CREATED_SHIPMENT_RESPONSE]
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

        self.assertResponseNoErrors(response)  # type: ignore
        self.assertDictEqual(
            {
                "status": response_data["status"],
                "carrier_name": response_data["carrier_name"],
                "service": response_data["service"],
                "tracking_number": response_data["tracking_number"],
                "services": response_data["services"],
                "rates_count": len(response_data["rates"]),
            },
            {
                "status": "created",
                "carrier_name": "canadapost",
                "service": "canadapost_priority",
                "tracking_number": "123456789012",
                "services": ["canadapost_priority"],
                "rates_count": 1,
            },
        )


class TestSingleCallWithAlternativeServices(APITestCase):
    """Test single call label purchase with has_alternative_services flag (skip rate fetching)."""

    def test_single_call_label_purchase_skip_rates(self):
        """
        Test that when has_alternative_services=True and service is specified,
        rate fetching is skipped and label is purchased directly.
        Carrier is resolved from the service name.
        """
        url = reverse("karrio.server.manager:shipment-list")
        data = SINGLE_CALL_SKIP_RATES_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

            # Verify only 1 call was made (rates were skipped)
            self.assertEqual(mock.call_count, 1)

        self.assertResponseNoErrors(response)  # type: ignore
        self.assertDictEqual(
            {
                "status": response_data["status"],
                "carrier_name": response_data["carrier_name"],
                "service": response_data["service"],
                "tracking_number": response_data["tracking_number"],
                "has_alternative_services": response_data["selected_rate"]["meta"].get(
                    "has_alternative_services"
                ),
            },
            {
                "status": "created",
                "carrier_name": "canadapost",
                "service": "canadapost_priority",
                "tracking_number": "123456789012",
                "has_alternative_services": True,
            },
        )

    def test_single_call_label_purchase_skip_rates_with_carrier_ids(self):
        """
        Test that when has_alternative_services=True, service, and carrier_ids are specified,
        rate fetching is skipped and label is purchased directly.
        """
        url = reverse("karrio.server.manager:shipment-list")
        data = {**SINGLE_CALL_SKIP_RATES_DATA, "carrier_ids": ["canadapost"]}

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

            # Verify only 1 call was made (rates were skipped)
            self.assertEqual(mock.call_count, 1)

        self.assertResponseNoErrors(response)  # type: ignore
        self.assertDictEqual(
            {
                "status": response_data["status"],
                "carrier_name": response_data["carrier_name"],
                "service": response_data["service"],
                "tracking_number": response_data["tracking_number"],
                "has_alternative_services": response_data["selected_rate"]["meta"].get(
                    "has_alternative_services"
                ),
            },
            {
                "status": "created",
                "carrier_name": "canadapost",
                "service": "canadapost_priority",
                "tracking_number": "123456789012",
                "has_alternative_services": True,
            },
        )


SHIPMENT_DATA = {
    "recipient": {
        "address_line1": "125 Church St",
        "person_name": "John Poop",
        "company_name": "A corp.",
        "phone_number": "514 000 0000",
        "city": "Moncton",
        "country_code": "CA",
        "postal_code": "E1C4Z8",
        "residential": False,
        "state_code": "NB",
    },
    "shipper": {
        "address_line1": "5840 Oak St",
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "phone_number": "514 000 9999",
        "city": "Vancouver",
        "country_code": "CA",
        "postal_code": "V6M2V9",
        "residential": False,
        "state_code": "BC",
    },
    "parcels": [
        {
            "weight": 1,
            "weight_unit": "KG",
            "package_preset": "canadapost_corrugated_small_box",
        }
    ],
    "payment": {"currency": "CAD", "paid_by": "sender"},
    "carrier_ids": ["canadapost"],
}

SHIPMENT_RATES = {
    "rates": [
        {
            "id": ANY,
            "object_type": "rate",
            "carrier_name": "canadapost",
            "carrier_id": "canadapost",
            "currency": "CAD",
            "estimated_delivery": ANY,
            "service": "canadapost_priority",
            "total_charge": 106.71,
            "transit_days": 2,
            "extra_charges": [
                {
                    "name": "Duty and taxes",
                    "amount": 13.92,
                    "currency": "CAD",
                    "id": ANY,
                },
                {"name": "Fuel surcharge", "amount": 2.7, "currency": "CAD", "id": ANY},
                {"name": "SMB Savings", "amount": -11.74, "currency": "CAD", "id": ANY},
                {"name": "Discount", "amount": -9.04, "currency": "CAD", "id": ANY},
                {
                    "name": "Base surcharge",
                    "amount": 101.83,
                    "currency": "CAD",
                    "id": ANY,
                },
            ],
            "meta": {
                "ext": "canadapost",
                "carrier": "canadapost",
                "rate_provider": "canadapost",
                "service_name": "CANADAPOST PRIORITY",
                "carrier_connection_id": ANY,
            },
            "test_mode": True,
        }
    ]
}

SHIPMENT_RESPONSE = {
    "id": ANY,
    "object_type": "shipment",
    "status": "draft",
    "carrier_name": None,
    "carrier_id": None,
    "label_type": "PDF",
    "label_url": None,
    "invoice_url": None,
    "meta": {"request_id": ANY},
    "metadata": {},
    "tracking_number": None,
    "shipment_identifier": None,
    "selected_rate": None,
    "selected_rate_id": None,
    **SHIPMENT_RATES,
    "is_return": False,
    "tracking_url": None,
    "tracker_id": None,
    "shipper": {
        "id": ANY,
        "object_type": "address",
        "postal_code": "V6M2V9",
        "city": "Vancouver",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "+1 514-000-9999",
        "state_code": "BC",
        "street_number": None,
        "residential": False,
        "address_line1": "5840 Oak St",
        "address_line2": None,
        "validate_location": False,
        "validation": None,
        "meta": {},
    },
    "recipient": {
        "id": ANY,
        "object_type": "address",
        "postal_code": "E1C4Z8",
        "city": "Moncton",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "John Poop",
        "company_name": "A corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "+1 514-000-0000",
        "state_code": "NB",
        "street_number": None,
        "residential": False,
        "address_line1": "125 Church St",
        "address_line2": None,
        "validate_location": False,
        "validation": None,
        "meta": {},
    },
    "parcels": [
        {
            "id": ANY,
            "object_type": "parcel",
            "weight": 1.0,
            "width": 42.0,
            "height": 32.0,
            "length": 32.0,
            "packaging_type": None,
            "package_preset": "canadapost_corrugated_small_box",
            "description": None,
            "content": None,
            "is_document": False,
            "items": [],
            "weight_unit": "KG",
            "dimension_unit": "CM",
            "freight_class": None,
            "reference_number": ANY,
            "options": {},
            "meta": {},
        }
    ],
    "payment": {"account_number": None, "currency": "CAD", "paid_by": "sender"},
    "return_address": None,
    "billing_address": None,
    "services": [],
    "options": {"shipping_date": ANY, "shipment_date": ANY},
    "customs": None,
    "reference": None,
    "order_id": None,
    "carrier_ids": ["canadapost"],
    "service": None,
    "created_at": ANY,
    "test_mode": True,
    "is_archived": False,
    "archived_at": None,
    "messages": [],
    "shipping_documents": [],
    "is_return": False,
    "return_shipment": None,
}

SHIPMENT_OPTIONS = {
    "options": {
        "insurance": 54,
        "currency": "CAD",
        "shipment_date": "2050-01-01",
        "shipping_date": "2050-01-01T10:30",
    },
}

RETURNED_RATES_VALUE = [
    [
        RateDetails(
            carrier_id="canadapost",
            carrier_name="canadapost",
            currency="CAD",
            transit_days=2,
            service="canadapost_priority",
            total_charge=106.71,
            extra_charges=[
                ChargeDetails(amount=13.92, currency="CAD", name="Duty and taxes"),
                ChargeDetails(amount=2.7, currency="CAD", name="Fuel surcharge"),
                ChargeDetails(amount=-11.74, currency="CAD", name="SMB Savings"),
                ChargeDetails(amount=-9.04, currency="CAD", name="Discount"),
                ChargeDetails(amount=101.83, currency="CAD", name="Base surcharge"),
            ],
        )
    ],
    [],
]

SHIPMENT_PURCHASE_DATA = {"selected_rate_id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4"}

SELECTED_RATE = {
    "id": ANY,
    "object_type": "rate",
    "carrier_id": "canadapost",
    "carrier_name": "canadapost",
    "currency": "CAD",
    "estimated_delivery": None,
    "extra_charges": [
        {"amount": 2.7, "currency": "CAD", "name": "Fuel surcharge"},
        {"amount": -11.74, "currency": "CAD", "name": "SMB Savings"},
    ],
    "service": "canadapost_priority",
    "total_charge": 106.71,
    "transit_days": 2,
    "meta": {
        "ext": "canadapost",
        "carrier": "canadapost",
        "carrier_connection_id": ANY,
        "rate_provider": "canadapost",
        "service_name": "CANADAPOST PRIORITY",
    },
    "test_mode": True,
}

CREATED_SHIPMENT_RESPONSE = (
    ShipmentDetails(
        carrier_id="canadapost",
        carrier_name="canadapost",
        tracking_number="123456789012",
        shipment_identifier="123456789012",
        docs=dict(label="==apodifjoefr"),
    ),
    [],
)

RETURNED_CANCEL_VALUE = (
    ConfirmationDetails(
        carrier_name="canadapost",
        carrier_id="canadapost",
        success=True,
        operation="Cancel Shipment",
    ),
    [],
)

PURCHASED_SHIPMENT = {
    "id": ANY,
    "object_type": "shipment",
    "tracking_url": "/v1/trackers/canadapost/123456789012",
    "shipper": {
        "id": "adr_111122223333",
        "postal_code": "E1C4Z8",
        "city": "Moncton",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "John Poop",
        "company_name": "A corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "514 000 0000",
        "state_code": "NB",
        "street_number": None,
        "residential": False,
        "address_line1": "125 Church St",
        "address_line2": None,
        "validate_location": False,
        "object_type": "address",
        "validation": None,
        "meta": {},
    },
    "recipient": {
        "id": "adr_444455556666",
        "postal_code": "V6M2V9",
        "city": "Vancouver",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "514 000 9999",
        "state_code": "BC",
        "street_number": None,
        "residential": False,
        "address_line1": "5840 Oak St",
        "address_line2": None,
        "validate_location": False,
        "object_type": "address",
        "validation": None,
        "meta": {},
    },
    "parcels": [
        {
            "id": "pcl_777788889999",
            "weight": 1.0,
            "width": 42.0,
            "height": 32.0,
            "length": 32.0,
            "packaging_type": None,
            "package_preset": "canadapost_corrugated_small_box",
            "description": None,
            "content": None,
            "is_document": False,
            "weight_unit": "KG",
            "dimension_unit": "CM",
            "items": [],
            "freight_class": None,
            "reference_number": ANY,
            "object_type": "parcel",
            "options": {},
            "meta": {},
        }
    ],
    "services": [],
    "options": {"shipping_date": ANY, "shipment_date": ANY},
    "payment": {"paid_by": "sender", "currency": "CAD", "account_number": None},
    "return_address": None,
    "billing_address": None,
    "customs": None,
    "rates": [
        {
            "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
            "object_type": "rate",
            "carrier_name": "canadapost",
            "carrier_id": "canadapost",
            "currency": "CAD",
            "estimated_delivery": None,
            "service": "canadapost_priority",
            "total_charge": 106.71,
            "transit_days": 2,
            "extra_charges": [
                {"name": "Base charge", "amount": 101.83, "currency": "CAD", "id": None},
                {"name": "Fuel surcharge", "amount": 2.7, "currency": "CAD", "id": None},
                {"name": "SMB Savings", "amount": -11.74, "currency": "CAD", "id": None},
                {"name": "Discount", "amount": -9.04, "currency": "CAD", "id": None},
                {
                    "name": "Duties and taxes",
                    "amount": 13.92,
                    "currency": "CAD",
                    "id": None,
                },
            ],
            "meta": {
                "service_name": "CANADAPOST PRIORITY",
                "rate_provider": "canadapost",
                "carrier_connection_id": ANY,
            },
            "test_mode": True,
        }
    ],
    "reference": None,
    "order_id": None,
    "label_type": "PDF",
    "carrier_ids": [],
    "tracker_id": ANY,
    "created_at": ANY,
    "metadata": {},
    "messages": [],
    "status": "created",
    "carrier_name": "canadapost",
    "carrier_id": "canadapost",
    "tracking_number": "123456789012",
    "shipment_identifier": "123456789012",
    "selected_rate": {
        "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
        "object_type": "rate",
        "carrier_name": "canadapost",
        "carrier_id": "canadapost",
        "currency": "CAD",
        "estimated_delivery": None,
        "service": "canadapost_priority",
        "total_charge": 106.71,
        "transit_days": 2,
        "extra_charges": [
            {"name": "Base charge", "amount": 101.83, "currency": "CAD", "id": None},
            {"name": "Fuel surcharge", "amount": 2.7, "currency": "CAD", "id": None},
            {"name": "SMB Savings", "amount": -11.74, "currency": "CAD", "id": None},
            {"name": "Discount", "amount": -9.04, "currency": "CAD", "id": None},
            {"name": "Duties and taxes", "amount": 13.92, "currency": "CAD", "id": None},
        ],
        "meta": {
            "ext": "canadapost",
            "carrier": "canadapost",
            "service_name": "CANADAPOST PRIORITY",
            "rate_provider": "canadapost",
            "carrier_connection_id": ANY,
        },
        "test_mode": True,
    },
    "meta": {
        "ext": "canadapost",
        "carrier": "canadapost",
        "rate_provider": "canadapost",
        "service_name": "CANADAPOST PRIORITY",
        "request_id": ANY,
    },
    "service": "canadapost_priority",
    "selected_rate_id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
    "test_mode": True,
    "is_archived": False,
    "archived_at": None,
    "label_url": ANY,
    "invoice_url": None,
    "shipping_documents": [
        {
            "category": "label",
            "format": "PDF",
            "url": ANY,
            "base64": "==apodifjoefr",
        }
    ],
    "is_return": False,
    "return_shipment": None,
}

CANCEL_RESPONSE = {
    "id": ANY,
    "object_type": "shipment",
    "tracking_url": None,
    "shipper": {
        "id": "adr_111122223333",
        "postal_code": "E1C4Z8",
        "city": "Moncton",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "John Poop",
        "company_name": "A corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "514 000 0000",
        "state_code": "NB",
        "street_number": None,
        "residential": False,
        "address_line1": "125 Church St",
        "address_line2": None,
        "validate_location": False,
        "object_type": "address",
        "validation": None,
        "meta": {},
    },
    "recipient": {
        "id": "adr_444455556666",
        "postal_code": "V6M2V9",
        "city": "Vancouver",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "514 000 9999",
        "state_code": "BC",
        "street_number": None,
        "residential": False,
        "address_line1": "5840 Oak St",
        "address_line2": None,
        "validate_location": False,
        "object_type": "address",
        "validation": None,
        "meta": {},
    },
    "parcels": [
        {
            "id": "pcl_777788889999",
            "weight": 1.0,
            "width": None,
            "height": None,
            "length": None,
            "packaging_type": None,
            "package_preset": "canadapost_corrugated_small_box",
            "description": None,
            "content": None,
            "is_document": False,
            "weight_unit": "KG",
            "dimension_unit": None,
            "items": [],
            "freight_class": None,
            "reference_number": ANY,
            "object_type": "parcel",
            "options": {},
            "meta": {},
        }
    ],
    "services": [],
    "options": {},
    "payment": {"paid_by": "sender", "currency": "CAD", "account_number": None},
    "return_address": None,
    "billing_address": None,
    "customs": None,
    "rates": [
        {
            "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
            "object_type": "rate",
            "carrier_name": "canadapost",
            "carrier_id": "canadapost",
            "currency": "CAD",
            "estimated_delivery": None,
            "service": "canadapost_priority",
            "total_charge": 106.71,
            "transit_days": 2,
            "extra_charges": [
                {
                    "name": "Base charge",
                    "amount": 101.83,
                    "currency": "CAD",
                    "id": None,
                },
                {
                    "name": "Fuel surcharge",
                    "amount": 2.7,
                    "currency": "CAD",
                    "id": None,
                },
                {
                    "name": "SMB Savings",
                    "amount": -11.74,
                    "currency": "CAD",
                    "id": None,
                },
                {"name": "Discount", "amount": -9.04, "currency": "CAD", "id": None},
                {
                    "name": "Duties and taxes",
                    "amount": 13.92,
                    "currency": "CAD",
                    "id": None,
                },
            ],
            "meta": {
                "carrier_connection_id": ANY,
                "rate_provider": "canadapost",
                "service_name": "CANADAPOST PRIORITY",
            },
            "test_mode": True,
        }
    ],
    "reference": None,
    "order_id": None,
    "label_type": None,
    "carrier_ids": [],
    "tracker_id": None,
    "created_at": ANY,
    "metadata": {},
    "messages": [],
    "status": "cancelled",
    "carrier_name": None,
    "carrier_id": None,
    "tracking_number": None,
    "shipment_identifier": None,
    "selected_rate": None,
    "meta": {},
    "service": None,
    "selected_rate_id": None,
    "test_mode": True,
    "is_archived": False,
    "archived_at": None,
    "label_url": None,
    "invoice_url": None,
    "shipping_documents": [],
    "is_return": False,
    "return_shipment": None,
}

CANCEL_PURCHASED_RESPONSE = {
    "id": ANY,
    "object_type": "shipment",
    "tracking_url": None,
    "shipper": {
        "id": "adr_111122223333",
        "postal_code": "E1C4Z8",
        "city": "Moncton",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "John Poop",
        "company_name": "A corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "514 000 0000",
        "state_code": "NB",
        "street_number": None,
        "residential": False,
        "address_line1": "125 Church St",
        "address_line2": None,
        "validate_location": False,
        "object_type": "address",
        "validation": None,
        "meta": {},
    },
    "recipient": {
        "id": "adr_444455556666",
        "postal_code": "V6M2V9",
        "city": "Vancouver",
        "federal_tax_id": None,
        "state_tax_id": None,
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "country_code": "CA",
        "email": None,
        "phone_number": "514 000 9999",
        "state_code": "BC",
        "street_number": None,
        "residential": False,
        "address_line1": "5840 Oak St",
        "address_line2": None,
        "validate_location": False,
        "object_type": "address",
        "validation": None,
        "meta": {},
    },
    "parcels": [
        {
            "id": "pcl_777788889999",
            "weight": 1.0,
            "width": None,
            "height": None,
            "length": None,
            "packaging_type": None,
            "package_preset": "canadapost_corrugated_small_box",
            "description": None,
            "content": None,
            "is_document": False,
            "weight_unit": "KG",
            "dimension_unit": None,
            "items": [],
            "freight_class": None,
            "reference_number": ANY,
            "object_type": "parcel",
            "options": {},
            "meta": {},
        }
    ],
    "services": [],
    "options": {},
    "payment": {"paid_by": "sender", "currency": "CAD", "account_number": None},
    "return_address": None,
    "billing_address": None,
    "customs": None,
    "rates": [
        {
            "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
            "object_type": "rate",
            "carrier_name": "canadapost",
            "carrier_id": "canadapost",
            "currency": "CAD",
            "estimated_delivery": None,
            "service": "canadapost_priority",
            "total_charge": 106.71,
            "transit_days": 2,
            "extra_charges": [
                {
                    "name": "Base charge",
                    "amount": 101.83,
                    "currency": "CAD",
                    "id": None,
                },
                {
                    "name": "Fuel surcharge",
                    "amount": 2.7,
                    "currency": "CAD",
                    "id": None,
                },
                {
                    "name": "SMB Savings",
                    "amount": -11.74,
                    "currency": "CAD",
                    "id": None,
                },
                {"name": "Discount", "amount": -9.04, "currency": "CAD", "id": None},
                {
                    "name": "Duties and taxes",
                    "amount": 13.92,
                    "currency": "CAD",
                    "id": None,
                },
            ],
            "meta": {
                "carrier_connection_id": ANY,
                "rate_provider": "canadapost",
                "service_name": "CANADAPOST PRIORITY",
            },
            "test_mode": True,
        }
    ],
    "reference": None,
    "order_id": None,
    "label_type": None,
    "carrier_ids": [],
    "tracker_id": None,
    "created_at": ANY,
    "metadata": {},
    "messages": [],
    "status": "cancelled",
    "carrier_name": "canadapost",
    "carrier_id": "canadapost",
    "tracking_number": None,
    "shipment_identifier": "123456789012",
    "selected_rate": {
        "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
        "object_type": "rate",
        "carrier_name": "canadapost",
        "carrier_id": "canadapost",
        "currency": "CAD",
        "estimated_delivery": None,
        "service": "canadapost_priority",
        "total_charge": 106.71,
        "transit_days": 2,
        "extra_charges": [
            {"name": "Base charge", "amount": 101.83, "currency": "CAD", "id": None},
            {"name": "Fuel surcharge", "amount": 2.7, "currency": "CAD", "id": None},
            {"name": "SMB Savings", "amount": -11.74, "currency": "CAD", "id": None},
            {"name": "Discount", "amount": -9.04, "currency": "CAD", "id": None},
            {"name": "Duties and taxes", "amount": 13.92, "currency": "CAD", "id": None},
        ],
        "meta": {
            "carrier_connection_id": ANY,
            "rate_provider": "canadapost",
            "service_name": "CANADAPOST PRIORITY",
        },
        "test_mode": True,
    },
    "meta": {},
    "service": "canadapost_priority",
    "selected_rate_id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
    "test_mode": True,
    "is_archived": False,
    "archived_at": None,
    "label_url": None,
    "invoice_url": None,
    "shipping_documents": [],
    "is_return": False,
    "return_shipment": None,
}

SINGLE_CALL_LABEL_DATA = {
    "recipient": {
        "address_line1": "125 Church St",
        "person_name": "John Poop",
        "company_name": "A corp.",
        "phone_number": "514 000 0000",
        "city": "Moncton",
        "country_code": "CA",
        "postal_code": "E1C4Z8",
        "residential": False,
        "state_code": "NB",
    },
    "shipper": {
        "address_line1": "5840 Oak St",
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "phone_number": "514 000 9999",
        "city": "Vancouver",
        "country_code": "CA",
        "postal_code": "V6M2V9",
        "residential": False,
        "state_code": "BC",
    },
    "parcels": [
        {
            "weight": 1,
            "weight_unit": "KG",
            "package_preset": "canadapost_corrugated_small_box",
        }
    ],
    "payment": {"currency": "CAD", "paid_by": "sender"},
    "service": "canadapost_priority",
    "carrier_ids": ["canadapost"],
    "options": {"insurance": 100},
}

SINGLE_CALL_SKIP_RATES_DATA = {
    # Note: No carrier_ids provided - carrier is resolved from service name
    "recipient": {
        "address_line1": "125 Church St",
        "person_name": "John Poop",
        "company_name": "A corp.",
        "phone_number": "514 000 0000",
        "city": "Moncton",
        "country_code": "CA",
        "postal_code": "E1C4Z8",
        "residential": False,
        "state_code": "NB",
    },
    "shipper": {
        "address_line1": "5840 Oak St",
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "phone_number": "514 000 9999",
        "city": "Vancouver",
        "country_code": "CA",
        "postal_code": "V6M2V9",
        "residential": False,
        "state_code": "BC",
    },
    "parcels": [
        {
            "weight": 1,
            "weight_unit": "KG",
            "package_preset": "canadapost_corrugated_small_box",
        }
    ],
    "payment": {"currency": "CAD", "paid_by": "sender"},
    "service": "canadapost_priority",
    "options": {"has_alternative_services": True},
}


class TestShipmentDocumentDownload(APITestCase):
    """Test shipment document download POST API."""

    def create_purchased_shipment(self):
        """Create and purchase a shipment via API."""
        url = reverse("karrio.server.manager:shipment-list")

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.side_effect = [RETURNED_RATES_VALUE, CREATED_SHIPMENT_RESPONSE]
            response = self.client.post(url, SINGLE_CALL_LABEL_DATA)
            return json.loads(response.content)

    def test_download_label_document(self):
        shipment = self.create_purchased_shipment()

        url = reverse(
            "karrio.server.manager:shipment-document-download",
            kwargs=dict(pk=shipment["id"], doc="label"),
        )
        response = self.client.post(url)
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertDictEqual(
            response_data,
            LABEL_DOCUMENT_RESPONSE,
        )

    def test_download_document_not_found(self):
        # Create a draft shipment (no label)
        url = reverse("karrio.server.manager:shipment-list")

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, SHIPMENT_DATA)
            shipment = json.loads(response.content)

        url = reverse(
            "karrio.server.manager:shipment-document-download",
            kwargs=dict(pk=shipment["id"], doc="label"),
        )
        response = self.client.post(url)

        self.assertEqual(response.status_code, status.HTTP_404_NOT_FOUND)

    def test_download_invalid_document_type(self):
        shipment = self.create_purchased_shipment()

        url = reverse(
            "karrio.server.manager:shipment-document-download",
            kwargs=dict(pk=shipment["id"], doc="invalid"),
        )
        response = self.client.post(url)

        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)

    def test_download_shipment_not_found(self):
        url = reverse(
            "karrio.server.manager:shipment-document-download",
            kwargs=dict(pk="shp_non_existent_id", doc="label"),
        )
        response = self.client.post(url)

        self.assertEqual(response.status_code, status.HTTP_404_NOT_FOUND)


class TestShipmentCancelIdempotent(APITestCase):
    """Test shipment cancel idempotency."""

    def test_cancel_already_cancelled_shipment_returns_202(self):
        # Create a shipment via API
        url = reverse("karrio.server.manager:shipment-list")

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, SHIPMENT_DATA)
            shipment = json.loads(response.content)

        # Cancel the shipment first time
        cancel_url = reverse(
            "karrio.server.manager:shipment-cancel",
            kwargs=dict(pk=shipment["id"]),
        )
        self.client.post(cancel_url)

        # Cancel again - should return 202
        response = self.client.post(cancel_url)
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_202_ACCEPTED)
        self.assertEqual(response_data["status"], "cancelled")


class TestShipmentCancelStateValidation(TestShipmentFixture):
    """Test that cancellation is allowed for created/draft shipments and rejected for in_transit.

    These tests directly verify the can_mutate_shipment(delete=True) guard and ensure
    the cancel API honours the correct state machine transitions.
    """

    def setUp(self) -> None:
        super().setUp()
        # Set up a purchased (created) shipment with carrier snapshot for cancel-with-carrier tests
        self.carrier = providers.CarrierConnection.objects.get(carrier_id="canadapost")
        self.shipment.shipment_identifier = "123456789012"
        self.shipment.carrier = create_carrier_snapshot(self.carrier)
        self.shipment.selected_rate = {
            "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
            "carrier_id": "canadapost",
            "carrier_name": "canadapost",
            "service": "canadapost_priority",
            "total_charge": 106.71,
            "currency": "CAD",
            "test_mode": True,
            "meta": {"carrier_connection_id": self.carrier.pk},
        }
        self.shipment.save()

    def _cancel_url(self):
        return reverse(
            "karrio.server.manager:shipment-cancel",
            kwargs=dict(pk=self.shipment.pk),
        )

    def test_cancel_allowed_for_created_shipment(self):
        """Cancellation must succeed for a shipment in 'created' state (purchased label)."""
        self.shipment.status = "created"
        self.shipment.save(update_fields=["status"])

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_CANCEL_VALUE
            response = self.client.post(self._cancel_url())
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response_data["status"], "cancelled")

    def test_cancel_allowed_for_draft_shipment(self):
        """Cancellation must succeed for a shipment in 'draft' state (no carrier API call)."""
        self.shipment.status = "draft"
        self.shipment.save(update_fields=["status"])

        response = self.client.post(self._cancel_url())
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response_data["status"], "cancelled")

    def test_cancel_rejected_for_in_transit_shipment(self):
        """Cancellation must be rejected for a shipment in 'in_transit' state."""
        self.shipment.status = "in_transit"
        self.shipment.save(update_fields=["status"])

        response = self.client.post(self._cancel_url())
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(response_data["errors"][0]["code"], "state_error")
        self.assertIn("in_transit", response_data["errors"][0]["message"])

    def test_cancel_rejected_for_delivered_shipment(self):
        """Cancellation must be rejected for a delivered shipment."""
        self.shipment.status = "delivered"
        self.shipment.save(update_fields=["status"])

        response = self.client.post(self._cancel_url())
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(response_data["errors"][0]["code"], "state_error")


class TestComputeEstimatedDelivery(APITestCase):
    """Test compute_estimated_delivery utility function."""

    def test_returns_estimated_delivery_from_rate(self):
        """Test that estimated_delivery is returned directly from selected_rate."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        selected_rate = {"estimated_delivery": "2024-01-20", "transit_days": 5}
        options = {"shipping_date": "2024-01-15"}

        estimated_delivery, shipping_date_str = compute_estimated_delivery(
            selected_rate, options
        )

        self.assertEqual(estimated_delivery, "2024-01-20")
        self.assertEqual(shipping_date_str, "2024-01-15")

    def test_computes_from_transit_days_when_no_estimated_delivery(self):
        """Test that estimated_delivery is computed from transit_days when not provided."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        selected_rate = {"transit_days": 5}
        options = {"shipping_date": "2024-01-15"}

        estimated_delivery, shipping_date_str = compute_estimated_delivery(
            selected_rate, options
        )

        self.assertEqual(estimated_delivery, "2024-01-20")
        self.assertEqual(shipping_date_str, "2024-01-15")

    def test_uses_shipment_date_option_as_fallback(self):
        """Test that shipment_date is used when shipping_date is not available."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        selected_rate = {"transit_days": 3}
        options = {"shipment_date": "2024-01-10"}

        estimated_delivery, shipping_date_str = compute_estimated_delivery(
            selected_rate, options
        )

        self.assertEqual(estimated_delivery, "2024-01-13")
        self.assertEqual(shipping_date_str, "2024-01-10")

    def test_returns_none_when_no_transit_days_or_estimated_delivery(self):
        """Test that None is returned when neither estimated_delivery nor transit_days are available."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        selected_rate = {}
        options = {"shipping_date": "2024-01-15"}

        estimated_delivery, shipping_date_str = compute_estimated_delivery(
            selected_rate, options
        )

        self.assertIsNone(estimated_delivery)
        self.assertEqual(shipping_date_str, "2024-01-15")

    def test_returns_none_when_no_shipping_date(self):
        """Test that None is returned when no shipping date is available."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        selected_rate = {"transit_days": 5}
        options = {}

        estimated_delivery, shipping_date_str = compute_estimated_delivery(
            selected_rate, options
        )

        self.assertIsNone(estimated_delivery)
        self.assertIsNone(shipping_date_str)

    def test_handles_none_inputs(self):
        """Test that None inputs are handled gracefully."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        estimated_delivery, shipping_date_str = compute_estimated_delivery(None, None)

        self.assertIsNone(estimated_delivery)
        self.assertIsNone(shipping_date_str)

    def test_handles_datetime_format_shipping_date(self):
        """Test that datetime format shipping_date is handled correctly."""
        from karrio.server.manager.serializers import compute_estimated_delivery

        selected_rate = {"transit_days": 2}
        options = {"shipping_date": "2024-01-15T10:30"}

        estimated_delivery, shipping_date_str = compute_estimated_delivery(
            selected_rate, options
        )

        self.assertEqual(estimated_delivery, "2024-01-17")
        self.assertEqual(shipping_date_str, "2024-01-15T10:30")


LABEL_DOCUMENT_RESPONSE = {
    "category": "label",
    "format": "PDF",
    "print_format": None,
    "base64": "==apodifjoefr",
    "url": ANY,
}


# ─────────────────────────────────────────────────────────────────────────────
# RETURN SHIPMENT TESTS
# ─────────────────────────────────────────────────────────────────────────────


CREATED_SHIPMENT_WITH_RETURN_RESPONSE = (
    ShipmentDetails(
        carrier_id="canadapost",
        carrier_name="canadapost",
        tracking_number="123456789012",
        shipment_identifier="123456789012",
        docs=dict(label="==apodifjoefr"),
        return_shipment=dict(
            tracking_number="987654321098",
            shipment_identifier="987654321098",
            tracking_url="https://tracking.example.com/987654321098",
            meta={"returnShipmentNo": "987654321098"},
        ),
    ),
    [],
)

RETURN_SHIPMENT_DATA = {
    "tracking_number": "987654321098",
    "shipment_identifier": "987654321098",
    "tracking_url": "https://tracking.example.com/987654321098",
    "meta": {"returnShipmentNo": "987654321098"},
}


class TestShipmentReturnShipment(TestShipmentFixture):
    """Test return_shipment field on purchased shipments."""

    def setUp(self) -> None:
        super().setUp()
        carrier = providers.CarrierConnection.objects.get(carrier_id="canadapost")
        self.shipment.rates = [
            {
                "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
                "carrier_id": "canadapost",
                "carrier_name": "canadapost",
                "currency": "CAD",
                "estimated_delivery": None,
                "extra_charges": [
                    {"amount": 101.83, "currency": "CAD", "name": "Base charge"},
                    {"amount": 2.7, "currency": "CAD", "name": "Fuel surcharge"},
                ],
                "service": "canadapost_priority",
                "total_charge": 106.71,
                "transit_days": 2,
                "test_mode": True,
                "meta": {
                    "rate_provider": "canadapost",
                    "service_name": "CANADAPOST PRIORITY",
                    "carrier_connection_id": carrier.pk,
                },
            }
        ]
        self.shipment.save()

    def test_purchase_shipment_with_return_shipment(self):
        """Test that return_shipment data from carrier is stored and returned."""
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_PURCHASE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_WITH_RETURN_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertDictEqual(response_data["return_shipment"], RETURN_SHIPMENT_DATA)

    def test_return_shipment_null_when_not_provided(self):
        """Test that return_shipment is null when carrier doesn't return it."""
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_PURCHASE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertIsNone(response_data["return_shipment"])

    def test_return_shipment_persisted_in_database(self):
        """Test that return_shipment is persisted in the database."""
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_PURCHASE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_WITH_RETURN_RESPONSE
            response = self.client.post(url, data)

        self.assertEqual(response.status_code, status.HTTP_200_OK)

        # Reload from DB and verify
        shipment = models.Shipment.objects.get(pk=self.shipment.pk)
        self.assertIsNotNone(shipment.return_shipment)
        self.assertEqual(
            shipment.return_shipment["tracking_number"], "987654321098"
        )
        self.assertEqual(
            shipment.return_shipment["tracking_url"],
            "https://tracking.example.com/987654321098",
        )


# ─────────────────────────────────────────────────────────────────────────────
# IS_RETURN FIELD TESTS
# ─────────────────────────────────────────────────────────────────────────────


RETURN_SHIPMENT_CREATE_DATA = {
    "recipient": {
        "address_line1": "125 Church St",
        "person_name": "John Poop",
        "company_name": "A corp.",
        "phone_number": "514 000 0000",
        "city": "Moncton",
        "country_code": "CA",
        "postal_code": "E1C4Z8",
        "residential": False,
        "state_code": "NB",
    },
    "shipper": {
        "address_line1": "5840 Oak St",
        "person_name": "Jane Doe",
        "company_name": "B corp.",
        "phone_number": "514 000 9999",
        "city": "Vancouver",
        "country_code": "CA",
        "postal_code": "V6M2V9",
        "residential": False,
        "state_code": "BC",
    },
    "parcels": [
        {
            "weight": 1,
            "weight_unit": "KG",
            "package_preset": "canadapost_corrugated_small_box",
        }
    ],
    "payment": {"currency": "CAD", "paid_by": "sender"},
    "carrier_ids": ["canadapost"],
    "is_return": True,
}


class TestReturnShipmentCreate(APITestCase):
    """Test creating a shipment with is_return=True."""

    def test_create_return_shipment_draft(self):
        """Test that a return shipment can be created in draft status with is_return=True."""
        url = reverse("karrio.server.manager:shipment-list")
        data = RETURN_SHIPMENT_CREATE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertTrue(response_data["is_return"])

    def test_create_non_return_shipment_default(self):
        """Test that is_return defaults to False when not provided."""
        url = reverse("karrio.server.manager:shipment-list")
        data = SHIPMENT_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertFalse(response_data["is_return"])

    def test_is_return_persisted_in_database(self):
        """Test that is_return is persisted to the database."""
        url = reverse("karrio.server.manager:shipment-list")
        data = RETURN_SHIPMENT_CREATE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_201_CREATED)

        # Verify persisted in DB
        shipment = models.Shipment.objects.get(pk=response_data["id"])
        self.assertTrue(shipment.is_return)


class TestReturnShipmentFilter(TestShipmentFixture):
    """Test filtering shipments by is_return."""

    def setUp(self) -> None:
        super().setUp()
        # Create a return shipment
        self.return_shipment = models.Shipment.objects.create(
            shipper=self.shipper_data,
            recipient=self.recipient_data,
            parcels=[self.parcel_data],
            created_by=self.user,
            test_mode=True,
            is_return=True,
            payment={"currency": "CAD", "paid_by": "sender"},
        )

    def test_filter_return_shipments(self):
        """Test filtering for return shipments only."""
        url = reverse("karrio.server.manager:shipment-list")
        response = self.client.get(f"{url}?is_return=true")
        response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_200_OK)
        results = response_data.get("results", response_data.get("shipments", []))
        self.assertTrue(all(s["is_return"] for s in results))
        self.assertEqual(len(results), 1)

    def test_filter_non_return_shipments(self):
        """Test filtering for non-return shipments only."""
        url = reverse("karrio.server.manager:shipment-list")
        response = self.client.get(f"{url}?is_return=false")
        response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_200_OK)
        results = response_data.get("results", response_data.get("shipments", []))
        self.assertTrue(all(not s["is_return"] for s in results))
        self.assertEqual(len(results), 1)

    def test_no_filter_returns_all(self):
        """Test that no filter returns both return and non-return shipments."""
        url = reverse("karrio.server.manager:shipment-list")
        response = self.client.get(url)
        response_data = json.loads(response.content)


        self.assertEqual(response.status_code, status.HTTP_200_OK)
        results = response_data.get("results", response_data.get("shipments", []))
        self.assertEqual(len(results), 2)


# ─────────────────────────────────────────────────────────────────────────────
# ORDER_ID FIELD TESTS
# ─────────────────────────────────────────────────────────────────────────────


class TestShipmentOrderId(APITestCase):
    """Test order_id field on shipments."""

    def test_create_shipment_with_order_id(self):
        """Verify shipment creation with order_id."""
        url = reverse("karrio.server.manager:shipment-list")
        data = {**SHIPMENT_DATA, "order_id": "ORD-12345"}

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertEqual(response_data["order_id"], "ORD-12345")

    def test_create_shipment_without_order_id(self):
        """Verify shipment creation without order_id returns null."""
        url = reverse("karrio.server.manager:shipment-list")

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, SHIPMENT_DATA)
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertIsNone(response_data["order_id"])

    def test_order_id_persisted_in_database(self):
        """Verify order_id is persisted in the database."""
        url = reverse("karrio.server.manager:shipment-list")
        data = {**SHIPMENT_DATA, "order_id": "ORD-DB-TEST"}

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = RETURNED_RATES_VALUE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_201_CREATED)

        shipment = models.Shipment.objects.get(pk=response_data["id"])
        self.assertEqual(shipment.order_id, "ORD-DB-TEST")


class TestShipmentOrderIdUpdate(TestShipmentFixture):
    """Test updating order_id on shipments."""

    def test_update_shipment_order_id(self):
        """Verify shipment order_id can be updated."""
        url = reverse(
            "karrio.server.manager:shipment-details",
            kwargs=dict(pk=self.shipment.pk),
        )
        response = self.client.put(url, {"order_id": "ORD-99999"})
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertEqual(response_data["order_id"], "ORD-99999")


class TestShipmentOrderIdFilter(TestShipmentFixture):
    """Test filtering shipments by order_id."""

    def setUp(self) -> None:
        super().setUp()
        self.shipment.order_id = "ORD-FILTER-TEST"
        self.shipment.save(update_fields=["order_id"])

    def test_filter_shipments_by_order_id(self):
        """Verify shipments can be filtered by order_id."""
        url = reverse("karrio.server.manager:shipment-list")
        response = self.client.get(f"{url}?order_id=ORD-FILTER")
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        results = response_data.get("results", response_data.get("shipments", []))
        self.assertGreaterEqual(len(results), 1)
        self.assertEqual(results[0]["order_id"], "ORD-FILTER-TEST")

    def test_filter_no_match_returns_empty(self):
        """Verify filter with no match returns empty results."""
        url = reverse("karrio.server.manager:shipment-list")
        response = self.client.get(f"{url}?order_id=NONEXISTENT")
        response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        results = response_data.get("results", response_data.get("shipments", []))
        self.assertEqual(len(results), 0)


# ─────────────────────────────────────────────────────────────────────────────
# EXTRA DOCUMENTS (RETURN LABEL, COD) TESTS
# ─────────────────────────────────────────────────────────────────────────────


CREATED_SHIPMENT_WITH_EXTRA_DOCS_RESPONSE = (
    ShipmentDetails(
        carrier_id="canadapost",
        carrier_name="canadapost",
        tracking_number="123456789012",
        shipment_identifier="123456789012",
        docs=Documents(
            label="==label_base64_content",
            extra_documents=[
                ShippingDocument(
                    category="return_label",
                    format="PDF",
                    base64="==return_label_base64",
                    print_format="910-300-710",
                ),
                ShippingDocument(
                    category="cod_document",
                    format="PDF",
                    base64="==cod_doc_base64",
                    print_format="A4",
                ),
            ],
        ),
        return_shipment=dict(
            tracking_number="987654321098",
            shipment_identifier="987654321098",
            tracking_url="https://tracking.example.com/987654321098",
            meta={"returnShipmentNo": "987654321098"},
        ),
    ),
    [],
)


PURCHASED_SHIPMENT_WITH_EXTRA_DOCS_SHIPPING_DOCUMENTS = [
    {
        "category": "label",
        "format": "PDF",
        "url": ANY,
        "base64": "==label_base64_content",
    },
    {
        "category": "return_label",
        "format": "PDF",
        "url": None,
        "base64": "==return_label_base64",
    },
    {
        "category": "cod_document",
        "format": "PDF",
        "url": None,
        "base64": "==cod_doc_base64",
    },
]

PERSISTED_EXTRA_DOCUMENTS = [
    {
        "category": "return_label",
        "format": "PDF",
        "base64": "==return_label_base64",
        "print_format": "910-300-710",
    },
    {
        "category": "cod_document",
        "format": "PDF",
        "base64": "==cod_doc_base64",
        "print_format": "A4",
    },
]


class TestShipmentExtraDocuments(TestShipmentFixture):
    """Test that extra_documents (return labels, COD docs) are saved and returned in shipping_documents."""

    def setUp(self) -> None:
        super().setUp()
        carrier = providers.CarrierConnection.objects.get(carrier_id="canadapost")
        self.shipment.rates = [
            {
                "id": "rat_f5c1317021cb4b3c8a5d3b7369ed99e4",
                "carrier_id": "canadapost",
                "carrier_name": "canadapost",
                "currency": "CAD",
                "estimated_delivery": None,
                "extra_charges": [
                    {"amount": 101.83, "currency": "CAD", "name": "Base charge"},
                ],
                "service": "canadapost_priority",
                "total_charge": 101.83,
                "transit_days": 2,
                "test_mode": True,
                "meta": {
                    "rate_provider": "canadapost",
                    "service_name": "CANADAPOST PRIORITY",
                    "carrier_connection_id": carrier.pk,
                },
            }
        ]
        self.shipment.save()

    def test_purchase_returns_multiple_shipping_documents(self):
        """Test that shipping_documents includes label + extra_documents (return label, COD)."""
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_PURCHASE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_WITH_EXTRA_DOCS_RESPONSE
            response = self.client.post(url, data)
            response_data = json.loads(response.content)

        self.assertEqual(response.status_code, status.HTTP_200_OK)
        self.assertListEqual(
            response_data["shipping_documents"],
            PURCHASED_SHIPMENT_WITH_EXTRA_DOCS_SHIPPING_DOCUMENTS,
        )

    def test_extra_documents_persisted_in_database(self):
        """Test that extra_documents are persisted in the database."""
        url = reverse(
            "karrio.server.manager:shipment-purchase",
            kwargs=dict(pk=self.shipment.pk),
        )
        data = SHIPMENT_PURCHASE_DATA

        with patch("karrio.server.core.gateway.utils.identity") as mock:
            mock.return_value = CREATED_SHIPMENT_WITH_EXTRA_DOCS_RESPONSE
            response = self.client.post(url, data)

        self.assertEqual(response.status_code, status.HTTP_200_OK)

        # Reload from DB and verify extra_documents are saved
        shipment = models.Shipment.objects.get(pk=self.shipment.pk)
        self.assertListEqual(
            shipment.extra_documents,
            PERSISTED_EXTRA_DOCUMENTS,
        )


class TestShipmentKeywordSearch(TestShipmentFixture):
    """The dashboard search must find a shipment by any reference a human
    holds: the Shopify number, the Sales Order or the ERP shipment name —
    including the digit fragments operators actually type."""

    def setUp(self) -> None:
        super().setUp()
        self.shipment.reference = "SO-Shopify-04886"
        self.shipment.tracking_number = "SO-Shopify-04886"
        self.shipment.metadata = {
            "sales_order": "SO-Shopify-04886",
            "shopify_order_number": "#2026-28141",
            "karrio_shipment": "KAR-SHIP-2026-01180",
        }
        self.shipment.save()

    def test_finds_shipment_by_any_reference_form(self):
        import karrio.server.core.filters as core_filters

        for keyword in [
            "#2026-28141",
            "2026-28141",
            "28141",
            "SO-Shopify-04886",
            "so-shopify-04886",
            "KAR-SHIP-2026-01180",
            "01180",
            "KAR-01180",
        ]:
            with self.subTest(keyword=keyword):
                queryset = core_filters.ShipmentFilters(
                    {"keyword": keyword}, queryset=models.Shipment.objects.all()
                ).qs
                self.assertIn(self.shipment, queryset)

    def test_unrelated_keyword_matches_nothing(self):
        import karrio.server.core.filters as core_filters

        queryset = core_filters.ShipmentFilters(
            {"keyword": "totally-absent-9797"}, queryset=models.Shipment.objects.all()
        ).qs
        self.assertNotIn(self.shipment, queryset)


class TestShipmentWorklistFilters(TestShipmentFixture):
    """The dashboard worklist must be filterable by the two facts the ERP
    mirrors onto the shipment metadata: the source warehouse and the
    fulfilment route (Monta 3PL, own delivery, own carrier, external)."""

    def setUp(self) -> None:
        super().setUp()
        self.shipment.metadata = {
            "source_warehouse": "Veemarkt - B",
            "fulfilment_mode": "own_delivery",
        }
        self.shipment.save()

        self.monta = self._shipment(
            source_warehouse="Monta Nieuwegein - B",
            fulfilment_mode="monta",
        )
        self.external = self._shipment(
            source_warehouse="DHL Beringe - B",
            fulfilment_mode="external",
        )
        self.unmirrored = self._shipment()

    def _shipment(self, **metadata) -> models.Shipment:
        return models.Shipment.objects.create(
            shipper=self.shipper_data,
            recipient=self.recipient_data,
            parcels=[self.parcel_data],
            created_by=self.user,
            test_mode=True,
            payment={"currency": "CAD", "paid_by": "sender"},
            metadata=metadata,
        )

    def _rest_filter(self, **params) -> list:
        """The REST path: a QueryDict, exactly what ShipmentList hands the
        filterset — a multi-select arrives comma separated or repeated."""
        from urllib.parse import urlencode
        from django.http import QueryDict

        return self._filtered(QueryDict(urlencode(params, doseq=True)))

    def _graph_filter(self, **params) -> list:
        """The GraphQL path: a plain dict, multi-selects as lists."""
        return self._filtered(params)

    def _filtered(self, data) -> list:
        import karrio.server.core.filters as core_filters

        return list(
            core_filters.ShipmentFilters(
                data, queryset=models.Shipment.objects.all()
            ).qs
        )

    def test_warehouse_matches_case_insensitively_and_partially(self):
        for value in ["Veemarkt - B", "veemarkt", "MARKT", "markt - b"]:
            with self.subTest(warehouse=value):
                self.assertEqual(self._rest_filter(warehouse=value), [self.shipment])
                self.assertEqual(self._graph_filter(warehouse=value), [self.shipment])

    def test_warehouse_excludes_other_warehouses(self):
        self.assertEqual(self._rest_filter(warehouse="Monta"), [self.monta])
        self.assertEqual(self._rest_filter(warehouse="no-such-warehouse"), [])

    def test_fulfilment_mode_selects_a_single_route(self):
        self.assertEqual(
            self._rest_filter(fulfilment_mode="own_delivery"), [self.shipment]
        )
        self.assertEqual(self._graph_filter(fulfilment_mode=["monta"]), [self.monta])

    def test_fulfilment_mode_accepts_a_comma_list(self):
        self.assertCountEqual(
            self._rest_filter(fulfilment_mode="monta,external"),
            [self.monta, self.external],
        )

    def test_fulfilment_mode_accepts_repeated_query_params(self):
        self.assertCountEqual(
            self._rest_filter(fulfilment_mode=["monta", "external"]),
            [self.monta, self.external],
        )

    def test_fulfilment_mode_accepts_a_list_from_graphql(self):
        self.assertCountEqual(
            self._graph_filter(fulfilment_mode=["monta", "external"]),
            [self.monta, self.external],
        )

    def test_shipments_without_mirrored_metadata_are_never_selected(self):
        self.assertNotIn(self.unmirrored, self._rest_filter(warehouse="B"))
        self.assertNotIn(
            self.unmirrored,
            self._rest_filter(
                fulfilment_mode="monta,own_delivery,own_carrier,external"
            ),
        )

    def test_both_filters_combine(self):
        self.assertEqual(
            self._rest_filter(warehouse="monta", fulfilment_mode="monta"),
            [self.monta],
        )
        self.assertEqual(
            self._rest_filter(warehouse="veemarkt", fulfilment_mode="monta"),
            [],
        )


class TestPurchasedShipmentMetadataUpdate(TestShipmentFixture):
    """A purchased shipment must still accept a metadata-only update.

    can_mutate_shipment exempts metadata-only requests on purpose — metadata is
    bookkeeping about the shipment, not the shipment — but ShipmentDetails.put
    used to map the payload first, and ShipmentUpdateData.map mutates the dict
    it is handed by adding an empty `options`. The exemption therefore never
    fired through HTTP, and the ERP's status mirror stopped landing the moment
    a label was bought (its erp_status stayed "Synced" on every shipped order).
    """

    def setUp(self) -> None:
        super().setUp()
        self.shipment.status = "in_transit"
        self.shipment.metadata = {"erp_status": "Label Created"}
        self.shipment.save()

    def test_metadata_only_update_survives_a_purchased_shipment(self):
        response = self.client.put(
            reverse("karrio.server.manager:shipment-details", kwargs=dict(pk=self.shipment.pk)),
            data=dict(metadata={"erp_status": "In Transit", "source_warehouse": "Veemarkt - B"}),
        )

        self.assertResponseNoErrors(response)
        self.shipment.refresh_from_db()
        self.assertEqual(self.shipment.metadata["erp_status"], "In Transit")
        self.assertEqual(self.shipment.metadata["source_warehouse"], "Veemarkt - B")

    def test_a_wider_update_is_still_refused(self):
        """The exemption is metadata-only; everything else still respects the
        shipment's state."""
        response = self.client.put(
            reverse("karrio.server.manager:shipment-details", kwargs=dict(pk=self.shipment.pk)),
            data=dict(metadata={"erp_status": "In Transit"}, reference="SO-Shopify-00001"),
        )

        self.assertEqual(response.status_code, status.HTTP_409_CONFLICT)


class TestPendingAddressSyncUpdates(TestShipmentFixture):
    """A draft whose recipient was just corrected waits on the ERP
    (meta.address_sync_pending): nothing may be rated or bought on the
    unvalidated address, but the ERP must still be able to write metadata on
    it and to say when the wait is over."""

    def setUp(self) -> None:
        super().setUp()
        self.shipment.meta = {**(self.shipment.meta or {}), "address_sync_pending": True}
        self.shipment.metadata = {"sales_order": "SO-1", "address_review_required": True}
        self.shipment.save()
        self.url = reverse(
            "karrio.server.manager:shipment-details", kwargs=dict(pk=self.shipment.pk)
        )

    def test_metadata_only_update_is_allowed_while_pending(self):
        # The ERP nulls the review keys of a draft it just voided; on a
        # corrected draft that cleanup bounced with the rating/purchase 409.
        response = self.client.put(
            self.url, data=dict(metadata={"address_review_required": None}), format="json"
        )

        self.assertResponseNoErrors(response)
        self.shipment.refresh_from_db()
        self.assertNotIn("address_review_required", self.shipment.metadata)
        self.assertTrue(self.shipment.meta["address_sync_pending"])

    def test_address_sync_done_ends_the_wait(self):
        response = self.client.put(
            self.url,
            data=dict(metadata={"address_sync_error": None}, address_sync_done=True),
            format="json",
        )

        self.assertResponseNoErrors(response)
        self.shipment.refresh_from_db()
        self.assertNotIn("address_sync_pending", self.shipment.meta)
        self.assertNotIn("address_sync_done", self.shipment.meta)
        self.assertEqual(self.shipment.metadata["sales_order"], "SO-1")

    def test_address_sync_done_alone_touches_nothing_else(self):
        before = dict(options=self.shipment.options, label_type=self.shipment.label_type)
        response = self.client.put(self.url, data=dict(address_sync_done=True), format="json")

        self.assertResponseNoErrors(response)
        self.shipment.refresh_from_db()
        self.assertNotIn("address_sync_pending", self.shipment.meta)
        self.assertEqual(self.shipment.options, before["options"])
        self.assertEqual(self.shipment.label_type, before["label_type"])

    def test_a_wider_update_is_still_refused_while_pending(self):
        response = self.client.put(
            self.url, data=dict(reference="SO-Shopify-00001"), format="json"
        )

        self.assertEqual(response.status_code, status.HTTP_409_CONFLICT)
        self.assertIn("awaiting ERP validation", str(response.data))


class TestShipmentERPAction(TestShipmentFixture):
    """The ERP relay endpoint must forward the request body as the ERP
    method's arguments, and refuse anything outside the whitelist."""

    def setUp(self) -> None:
        super().setUp()
        self.shipment.metadata = {"karrio_shipment": "KAR-SHIP-2026-00001"}
        self.shipment.save()

    def _url(self, action: str) -> str:
        return reverse(
            "karrio.server.manager:shipment-erp-action",
            kwargs=dict(pk=self.shipment.pk, action=action),
        )

    def test_request_body_is_forwarded_as_method_arguments(self):
        with patch("karrio.server.core.erp_gate.run_erp_shipment_action") as run_action:
            run_action.return_value = {"message": "Outcome recorded."}
            response = self.client.post(
                self._url("record-delivery-outcome"),
                data=dict(outcome="delivered", note="left with neighbour"),
                format="json",
            )

        self.assertResponseNoErrors(response)
        _shipment, action = run_action.call_args[0]
        self.assertEqual(action, "record_delivery_outcome")
        self.assertEqual(
            run_action.call_args[1]["args"],
            {"outcome": "delivered", "note": "left with neighbour"},
        )

    def test_the_signed_in_user_is_passed_as_actor(self):
        # Not the body: a caller cannot name someone else as the actor.
        with patch("karrio.server.core.erp_gate.run_erp_shipment_action") as run_action:
            run_action.return_value = {"message": "Address confirmed."}
            response = self.client.post(
                self._url("confirm-address"),
                data=dict(reason="Verified via Street View", actor="someone@else"),
                format="json",
            )

        self.assertResponseNoErrors(response)
        self.assertEqual(run_action.call_args[1]["actor"], self.user.email)

    def test_parameterless_action_forwards_no_arguments(self):
        with patch("karrio.server.core.erp_gate.run_erp_shipment_action") as run_action:
            run_action.return_value = {"message": "Shipment cancelled."}
            response = self.client.post(self._url("cancel-shipment"), format="json")

        self.assertResponseNoErrors(response)
        self.assertIsNone(run_action.call_args[1]["args"])

    def test_unexpected_argument_is_a_bad_request(self):
        response = self.client.post(
            self._url("mark-picked"),
            data=dict(outcome="delivered"),
            format="json",
        )

        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)

    def test_unknown_action_is_a_bad_request(self):
        response = self.client.post(self._url("delete"), format="json")

        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)


class TestERPPrintBatches(TestShipmentFixture):
    """Pick & Print's print-batch relay: the routes hand the ERP's answer back
    verbatim, and a batch can only be opened over the caller's own shipments."""

    def setUp(self) -> None:
        super().setUp()
        self.shipment.metadata = {"karrio_shipment": "KAR-SHIP-2026-00001"}
        self.shipment.save()

    def test_open_relays_the_ids_and_returns_the_erp_answer(self):
        answer = {
            "enabled": True,
            "batch": "KPB-2026-00001",
            "held": [self.shipment.pk],
            "unknown": [],
        }
        with patch("karrio.server.core.erp_gate.run_erp_print_batch_open") as run_open:
            run_open.return_value = answer
            response = self.client.post(
                reverse("karrio.server.manager:erp-print-batches"),
                data=dict(shipment_ids=[self.shipment.pk]),
                format="json",
            )

        self.assertResponseNoErrors(response)
        self.assertDictEqual(response.data, answer)
        run_open.assert_called_once_with([self.shipment.pk])

    def test_open_forwards_the_prestage_request_and_the_row_label(self):
        answer = {
            "enabled": True,
            "batch": "KPB-2026-00012",
            "held": [self.shipment.pk],
            "unknown": [],
            "prestaged": True,
        }
        with patch("karrio.server.core.erp_gate.run_erp_print_batch_open") as run_open:
            run_open.return_value = answer
            response = self.client.post(
                reverse("karrio.server.manager:erp-print-batches"),
                data=dict(
                    shipment_ids=[self.shipment.pk],
                    prestaged=True,
                    row_label="BAM-01",
                ),
                format="json",
            )

        self.assertResponseNoErrors(response)
        self.assertDictEqual(response.data, answer)
        run_open.assert_called_once_with(
            [self.shipment.pk], prestaged=True, row_label="BAM-01"
        )

    def test_open_without_prestage_reaches_the_erp_exactly_as_before(self):
        with patch("karrio.server.core.erp_gate.requests.post") as transport:
            transport.return_value.status_code = 200
            transport.return_value.json.return_value = {"message": {}}
            with self.settings(ERP_GATE_URL="https://erp.test", ERP_GATE_TOKEN="t"):
                response = self.client.post(
                    reverse("karrio.server.manager:erp-print-batches"),
                    data=dict(shipment_ids=[self.shipment.pk], prestaged=False),
                    format="json",
                )

        self.assertResponseNoErrors(response)
        self.assertEqual(
            transport.call_args.kwargs["json"], {"karrio_ids": [self.shipment.pk]}
        )

    def test_open_with_a_malformed_prestage_option_is_a_bad_request(self):
        for extra in (
            dict(prestaged="yes"),
            dict(prestaged=True, row_label="x" * 141),
        ):
            with self.subTest(extra=extra):
                with patch("karrio.server.core.erp_gate.requests.post") as transport:
                    response = self.client.post(
                        reverse("karrio.server.manager:erp-print-batches"),
                        data=dict(shipment_ids=[self.shipment.pk], **extra),
                        format="json",
                    )

                self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
                transport.assert_not_called()

    def test_status_relays_the_named_batches_and_returns_the_erp_answer(self):
        answer = {
            "batches": [
                {"batch": "KPB-2026-00012", "status": "Open", "total": 2, "attached": 1}
            ]
        }
        with patch(
            "karrio.server.core.erp_gate.run_erp_print_batch_status"
        ) as run_status:
            run_status.return_value = answer
            response = self.client.post(
                reverse("karrio.server.manager:erp-print-batch-status"),
                data=dict(batches=["KPB-2026-00012"]),
                format="json",
            )

        self.assertResponseNoErrors(response)
        self.assertDictEqual(response.data, answer)
        run_status.assert_called_once_with(["KPB-2026-00012"])

    def test_status_without_names_asks_for_the_list(self):
        for body in ({}, dict(batches=None)):
            with self.subTest(body=body):
                with patch(
                    "karrio.server.core.erp_gate.run_erp_print_batch_status"
                ) as run_status:
                    run_status.return_value = {"batches": []}
                    response = self.client.post(
                        reverse("karrio.server.manager:erp-print-batch-status"),
                        data=body,
                        format="json",
                    )

                self.assertResponseNoErrors(response)
                self.assertDictEqual(response.data, {"batches": []})
                run_status.assert_called_once_with(None)

    def test_status_with_a_malformed_body_is_a_bad_request(self):
        for batches in ("KPB-2026-00012", [""], [5]):
            with self.subTest(batches=batches):
                with patch("karrio.server.core.erp_gate.requests.post") as transport:
                    response = self.client.post(
                        reverse("karrio.server.manager:erp-print-batch-status"),
                        data=dict(batches=batches),
                        format="json",
                    )

                self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
                transport.assert_not_called()

    def test_status_refuses_a_caller_outside_the_erp_organization(self):
        from types import SimpleNamespace

        other_org = SimpleNamespace(id="org_other", is_active=True)
        with patch(
            "karrio.server.core.authentication.get_request_org",
            return_value=other_org,
        ), patch("karrio.server.core.erp_gate.requests.post") as transport:
            with self.settings(MULTI_ORGANIZATIONS=True, ERP_ORGANIZATION_ID="org_erp"):
                response = self.client.post(
                    reverse("karrio.server.manager:erp-print-batch-status"),
                    data=dict(batches=["KPB-2026-00012"]),
                    format="json",
                )

        self.assertEqual(response.status_code, status.HTTP_403_FORBIDDEN)
        transport.assert_not_called()

    def test_open_refuses_a_shipment_the_caller_cannot_see(self):
        with patch("karrio.server.core.erp_gate.run_erp_print_batch_open") as run_open:
            response = self.client.post(
                reverse("karrio.server.manager:erp-print-batches"),
                data=dict(shipment_ids=[self.shipment.pk, "shp_not_ours"]),
                format="json",
            )

        self.assertEqual(response.status_code, status.HTTP_404_NOT_FOUND)
        run_open.assert_not_called()

    def test_open_without_ids_is_a_bad_request(self):
        with patch("karrio.server.core.erp_gate.run_erp_print_batch_open") as run_open:
            response = self.client.post(
                reverse("karrio.server.manager:erp-print-batches"),
                data=dict(shipment_ids=[]),
                format="json",
            )

        self.assertEqual(response.status_code, status.HTTP_400_BAD_REQUEST)
        run_open.assert_not_called()

    def test_release_forwards_the_failed_ids(self):
        with patch(
            "karrio.server.core.erp_gate.run_erp_print_batch_release"
        ) as run_release:
            run_release.return_value = {"batch": "KPB-2026-00001", "status": "Queued"}
            response = self.client.post(
                reverse(
                    "karrio.server.manager:erp-print-batch-release",
                    kwargs=dict(name="KPB-2026-00001"),
                ),
                data=dict(failed_ids=["shp_failed"]),
                format="json",
            )

        self.assertResponseNoErrors(response)
        self.assertDictEqual(
            response.data, {"batch": "KPB-2026-00001", "status": "Queued"}
        )
        run_release.assert_called_once_with("KPB-2026-00001", ["shp_failed"])

    def test_release_forwards_the_purchases_never_attempted(self):
        with patch(
            "karrio.server.core.erp_gate.run_erp_print_batch_release"
        ) as run_release:
            run_release.return_value = {"batch": "KPB-2026-00001", "status": "Queued"}
            response = self.client.post(
                reverse(
                    "karrio.server.manager:erp-print-batch-release",
                    kwargs=dict(name="KPB-2026-00001"),
                ),
                data=dict(
                    failed_ids=["shp_failed", "shp_never"],
                    not_attempted_ids=["shp_never"],
                ),
                format="json",
            )

        self.assertResponseNoErrors(response)
        run_release.assert_called_once_with(
            "KPB-2026-00001",
            ["shp_failed", "shp_never"],
            not_attempted_ids=["shp_never"],
        )

    def test_release_without_a_body_means_nothing_failed(self):
        with patch(
            "karrio.server.core.erp_gate.run_erp_print_batch_release"
        ) as run_release:
            run_release.return_value = {"batch": "KPB-2026-00001", "status": "Queued"}
            response = self.client.post(
                reverse(
                    "karrio.server.manager:erp-print-batch-release",
                    kwargs=dict(name="KPB-2026-00001"),
                ),
                format="json",
            )

        self.assertResponseNoErrors(response)
        run_release.assert_called_once_with("KPB-2026-00001", [])

    def test_retry_refusal_carries_the_erp_sentence(self):
        from karrio.server.core.erp_gate import ERPRefusal

        with patch(
            "karrio.server.core.erp_gate.run_erp_print_batch_retry"
        ) as run_retry:
            run_retry.side_effect = ERPRefusal(
                "Nothing to retry: every label of this batch printed.",
                code="erp_action_refused",
                status_code=409,
            )
            response = self.client.post(
                reverse(
                    "karrio.server.manager:erp-print-batch-retry",
                    kwargs=dict(name="KPB-2026-00001"),
                ),
                format="json",
            )

        self.assertEqual(response.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(
            response.data["errors"][0]["message"],
            "Nothing to retry: every label of this batch printed.",
        )
        run_retry.assert_called_once_with("KPB-2026-00001")
