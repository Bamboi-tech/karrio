import io
import base64

from rest_framework import status, exceptions as drf_exceptions
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.pagination import LimitOffsetPagination
from django_filters.rest_framework import DjangoFilterBackend
from django_downloadview import VirtualDownloadView
from django.core.files.base import ContentFile
from django.urls import path, re_path

import karrio.lib as lib
import karrio.server.openapi as openapi
import karrio.server.core.filters as filters
import karrio.server.manager.models as models
from karrio.server.core.views.api import GenericAPIView, APIView
from karrio.server.core.authentication import AccessMixin
from karrio.server.core.filters import ShipmentFilters
from karrio.server.manager.router import router
from karrio.server.manager.serializers import (
    process_dictionaries_mutations,
    fetch_shipment_rates,
    PaginatedResult,
    ErrorResponse,
    ErrorMessages,
    Shipment,
    ShipmentData,
    ShipmentStatus,
    buy_shipment_label,
    can_mutate_shipment,
    finish_address_sync,
    ADDRESS_SYNC_DONE_FIELD,
    ShipmentSerializer,
    ShipmentRateData,
    ShipmentUpdateData,
    ShipmentPurchaseData,
    ShipmentCancelSerializer,
    ShippingDocument,
    PurchasedShipment,
)

ENDPOINT_ID = "$$$$$"  # This endpoint id is used to make operation ids unique make sure not to duplicate
Shipments = PaginatedResult("ShipmentList", Shipment)


class ShipmentList(GenericAPIView):
    throttle_scope = "carrier_request"
    pagination_class = type(
        "CustomPagination",
        (LimitOffsetPagination,),
        dict(default_limit=20, max_limit=200),
    )
    filter_backends = (DjangoFilterBackend,)
    filterset_class = ShipmentFilters
    serializer_class = Shipments
    model = models.Shipment

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}list",
        extensions={"x-operationId": "listShipments"},
        summary="List all shipments",
        parameters=filters.ShipmentFilters.parameters,
        responses={
            200: Shipment(),
            404: ErrorResponse(),
            500: ErrorResponse(),
        },
    )
    def get(self, _: Request):
        """
        Retrieve all shipments.
        """
        shipments = self.filter_queryset(self.get_queryset())
        page = self.paginate_queryset(shipments)

        return self.get_paginated_response(Shipment(page, many=True).data)

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}create",
        extensions={"x-operationId": "createShipment"},
        summary="Create a shipment",
        responses={
            201: Shipment(),
            400: ErrorResponse(),
            424: ErrorMessages(),
            500: ErrorResponse(),
        },
        request=ShipmentData(),
    )
    def post(self, request: Request):
        """
        Create a new shipment instance.
        """
        shipment = (
            ShipmentSerializer.map(data=request.data, context=request).save().instance
        )

        return Response(
            PurchasedShipment(shipment).data, status=status.HTTP_201_CREATED
        )


class ShipmentDetails(APIView):
    throttle_scope = "carrier_request"

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}retrieve",
        extensions={"x-operationId": "retrieveShipment"},
        summary="Retrieve a shipment",
        responses={
            200: Shipment(),
            404: ErrorResponse(),
            500: ErrorResponse(),
        },
    )
    def get(self, request: Request, pk: str):
        """
        Retrieve a shipment.
        """
        shipment = models.Shipment.access_by(request).get(pk=pk)

        return Response(Shipment(shipment).data)

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}update",
        extensions={"x-operationId": "updateShipment"},
        summary="Update a shipment",
        responses={
            200: Shipment(),
            404: ErrorResponse(),
            400: ErrorResponse(),
            409: ErrorResponse(),
            424: ErrorMessages(),
            500: ErrorResponse(),
        },
        request=ShipmentUpdateData(),
    )
    def put(self, request: Request, pk: str):
        """
        This operation allows for updating properties of a shipment including `label_type`, `reference`, `payment`, `options` and `metadata`.
        It is not for editing the parcels of a shipment.
        """
        shipment = models.Shipment.access_by(request).get(pk=pk)
        # Asked BEFORE the payload is mapped, and that ordering is the whole
        # point: ShipmentUpdateData.map mutates the dict it is handed, adding
        # an empty `options` to it. Running it first therefore turned every
        # metadata-only request into a two-key one and defeated the
        # metadata-only exemption in can_mutate_shipment, so a purchased
        # shipment refused metadata it is explicitly allowed to accept — which
        # is how the ERP's erp_status mirror silently stopped landing the
        # moment a label was bought.
        can_mutate_shipment(shipment, update=True, payload=request.data)

        # Bamboi fork: the ERP reports the recipient correction as processed.
        # A rebuilt draft ends the wait by itself (the old one is voided); this
        # is for the correction that changed nothing worth rebuilding, or that
        # the ERP refused — without it the draft said "validating" forever and
        # could never be rated or bought again. Write-only: it is not a
        # shipment property and never lands on the record.
        data = {
            key: value
            for key, value in request.data.items()
            if key != ADDRESS_SYNC_DONE_FIELD
        }
        sync_done = bool(request.data.get(ADDRESS_SYNC_DONE_FIELD))

        update = shipment
        if data:
            payload = ShipmentUpdateData.map(data=data).data
            update = (
                ShipmentSerializer.map(
                    shipment,
                    context=request,
                    data=process_dictionaries_mutations(
                        ["metadata", "options"], payload, shipment
                    ),
                )
                .save()
                .instance
            )

        if sync_done:
            finish_address_sync(update)

        return Response(Shipment(update).data)


class ShipmentCancel(APIView):
    throttle_scope = "carrier_request"

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}cancel",
        extensions={"x-operationId": "cancelShipment"},
        summary="Cancel a shipment",
        request=None,
        responses={
            200: Shipment(),
            304: Shipment(),
            404: ErrorResponse(),
            400: ErrorResponse(),
            409: ErrorResponse(),
            424: ErrorMessages(),
            500: ErrorResponse(),
        },
    )
    def post(self, request: Request, pk: str):
        """
        Void a shipment with the associated label.

        ``pk`` can be either the karrio shipment ID (``shp_…``) or a
        ``request_id`` stored in ``shipment.meta["request_id"]``.
        When multiple records share the same ``request_id`` the most
        recently created one is used.
        """
        # Try primary key first, fall back to meta__request_id
        qs = models.Shipment.access_by(request)
        try:
            shipment = qs.get(pk=pk)
        except models.Shipment.DoesNotExist:
            shipment = qs.filter(meta__request_id=pk).order_by("-created_at").first()

        if shipment is None:
            raise models.Shipment.DoesNotExist()

        # Return 202 if already cancelled (idempotent)
        if shipment.status == ShipmentStatus.cancelled.value:
            return Response(Shipment(shipment).data, status=status.HTTP_202_ACCEPTED)

        can_mutate_shipment(shipment, delete=True)

        update = ShipmentCancelSerializer.map(shipment, context=request).save().instance

        return Response(Shipment(update).data)


class ShipmentRates(APIView):
    throttle_scope = "carrier_request"

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}rates",
        summary="Fetch new shipment rates",
        responses={
            200: Shipment(),
            404: ErrorResponse(),
            400: ErrorResponse(),
            409: ErrorResponse(),
            424: ErrorMessages(),
            500: ErrorResponse(),
        },
        request=ShipmentRateData(),
    )
    def post(self, request: Request, pk: str):
        """
        Refresh the list of the shipment rates
        """
        shipment = models.Shipment.access_by(request).get(pk=pk)
        can_mutate_shipment(shipment, update=True)

        payload = ShipmentRateData.map(data=request.data).data

        update = fetch_shipment_rates(
            shipment,
            context=request,
            data=process_dictionaries_mutations(
                ["metadata", "options"], payload, shipment
            ),
        )

        return Response(Shipment(update).data)


class ShipmentPurchase(APIView):
    throttle_scope = "carrier_request"

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}purchase",
        summary="Buy a shipment label",
        responses={
            200: Shipment(),
            404: ErrorResponse(),
            400: ErrorResponse(),
            409: ErrorResponse(),
            424: ErrorMessages(),
            500: ErrorResponse(),
        },
        request=ShipmentPurchaseData(),
    )
    def post(self, request: Request, pk: str):
        """
        Select your preferred rates to buy a shipment label.
        """
        shipment = models.Shipment.access_by(request).get(pk=pk)
        can_mutate_shipment(shipment, purchase=True, update=True)

        payload = ShipmentPurchaseData.map(data=request.data).data

        update = buy_shipment_label(
            shipment,
            context=request,
            data=process_dictionaries_mutations(["metadata"], payload, shipment),
        )

        return Response(PurchasedShipment(update).data)


class ShipmentERPAction(APIView):
    """Bamboi fork: relay a warehouse action to the ERP (Mark Picked / Undo
    pick / Mark Out for Delivery / Mark Shipped / Cancel / Record delivery
    outcome) so the dashboard is a full workstation.

    The request body, when present, is the ERP method's arguments — the
    relay only forwards the argument names ERP_SHIPMENT_ACTIONS declares for
    that action and refuses anything else with a 400.

    The relay adds no business logic: the ERP document method enforces its
    own gates and mirrors the resulting erp_status back onto this shipment's
    metadata. See karrio.server.core.erp_gate.
    """

    throttle_scope = "carrier_request"

    @openapi.extend_schema(exclude=True)
    def post(self, request: Request, pk: str, action: str):
        from karrio.server.core.erp_gate import (
            run_erp_shipment_action,
            assert_erp_organization,
        )

        assert_erp_organization(request)
        shipment = models.Shipment.access_by(request).get(pk=pk)
        result = run_erp_shipment_action(
            shipment,
            action.replace("-", "_"),
            args=request.data or None,
            # Who pressed the button; the ERP only sees the relay's API user.
            # The full address goes to the ERP's audit over this direct call
            # only; the answer coming back carries names (see
            # erp_gate.attribute_dashboard_actor).
            actor=getattr(request.user, "email", None),
        )

        return Response(result)


class ERPFeatures(APIView):
    """Bamboi fork: relay the ERP's feature flags so the dashboard reads and
    toggles them without talking to Frappe directly.

    Thin by design — transport, fail-closed doctrine and payload validation
    live in karrio.server.core.erp_gate; the ERP owns the flag registry.
    """

    throttle_scope = "carrier_request"

    @openapi.extend_schema(exclude=True)
    def get(self, request: Request):
        from karrio.server.core.erp_gate import (
            run_erp_features_list,
            assert_erp_organization,
        )

        assert_erp_organization(request)
        return Response(run_erp_features_list())

    @openapi.extend_schema(exclude=True)
    def post(self, request: Request):
        from karrio.server.core.erp_gate import (
            run_erp_features_set,
            assert_erp_feature_manager,
        )

        assert_erp_feature_manager(request)
        data = request.data if isinstance(request.data, dict) else {}
        return Response(
            run_erp_features_set(
                data.get("key"), data.get("enabled"), actor=str(request.user.id)
            )
        )


class ERPPrintBatches(APIView):
    """Bamboi fork: open an ERP print batch for one Pick & Print row.

    The ERP holds the labels of these shipments (instead of auto-printing
    each on its purchase webhook) until the row is released, then prints
    them as one merged job. The ERP's answer is returned verbatim; see
    karrio.server.core.erp_gate for the transport and payload checks.
    """

    throttle_scope = "carrier_request"

    @openapi.extend_schema(exclude=True)
    def post(self, request: Request):
        from karrio.server.core.erp_gate import (
            run_erp_print_batch_open,
            validate_print_batch_ids,
        )

        data = request.data if isinstance(request.data, dict) else {}
        shipment_ids = validate_print_batch_ids(
            data.get("shipment_ids"), "shipment_ids"
        )
        # The ERP knows nothing of Karrio's orgs: only the caller's own
        # shipments may have their printing held.
        accessible = set(
            models.Shipment.access_by(request)
            .filter(id__in=shipment_ids)
            .values_list("id", flat=True)
        )
        if any(shipment_id not in accessible for shipment_id in shipment_ids):
            raise models.Shipment.DoesNotExist()

        # Pre-staging ("Labels klaarzetten") is opt-in per call: only the keys
        # the dashboard sent travel on, so a plain open stays the exact call
        # it was. The relay validates them before anything reaches the ERP.
        options = {key: data[key] for key in ("prestaged", "row_label") if key in data}
        return Response(run_erp_print_batch_open(shipment_ids, **options))


class ERPPrintBatchRelease(APIView):
    """Bamboi fork: release a held print batch once its row is bought.

    ``failed_ids`` names the shipments whose purchase failed, so the ERP
    stops waiting for their labels. Idempotent — the dashboard retries it.
    ``not_attempted_ids`` (pre-staged rows) names those of them no purchase
    was ever tried for; it travels on only when the dashboard sent it.
    """

    throttle_scope = "carrier_request"

    @openapi.extend_schema(exclude=True)
    def post(self, request: Request, name: str):
        from karrio.server.core.erp_gate import run_erp_print_batch_release

        data = request.data if isinstance(request.data, dict) else {}
        options = {key: data[key] for key in ("not_attempted_ids",) if key in data}
        return Response(
            run_erp_print_batch_release(name, data.get("failed_ids", []), **options)
        )


class ERPPrintBatchRetry(APIView):
    """Bamboi fork: send a released print batch to the printer again.

    The ERP's refusal (nothing to retry, previous job still alive) comes
    back as a 409 carrying its own sentence for the operator.
    """

    throttle_scope = "carrier_request"

    @openapi.extend_schema(exclude=True)
    def post(self, request: Request, name: str):
        from karrio.server.core.erp_gate import run_erp_print_batch_retry

        return Response(run_erp_print_batch_retry(name))


class ERPPrintBatchStatus(APIView):
    """Bamboi fork: where the Pick & Print popup's print batches are.

    ``{"batches": [names]}`` asks about those batches (labels attached so far,
    when the ERP releases them by itself); ``{"batches": null}`` lists the
    recent pre-staged batches, which is how the popup finds the rows it
    pre-staged before a reload. Read-only on the ERP side.
    """

    throttle_scope = "carrier_request"

    @openapi.extend_schema(exclude=True)
    def post(self, request: Request):
        from karrio.server.core.erp_gate import (
            assert_erp_organization,
            run_erp_print_batch_status,
        )

        # The list mode names batches of every row the ERP holds, not just
        # the caller's own shipments: only the ERP's organization may ask.
        assert_erp_organization(request)
        data = request.data if isinstance(request.data, dict) else {}
        return Response(run_erp_print_batch_status(data.get("batches")))


class ShipmentDocs(AccessMixin, VirtualDownloadView):
    @openapi.extend_schema(exclude=True)
    def get(
        self,
        request: Request,
        pk: str,
        doc: str = "label",
        format: str = "pdf",
        **kwargs,
    ):
        """Retrieve a shipment label or invoice."""
        from karrio.server.core.utils import validate_resource_token

        error = validate_resource_token(request, "shipment", [pk], doc)
        if error:
            return error

        query_params = request.GET.dict()

        self.shipment = models.Shipment.objects.filter(
            pk=pk, label__isnull=False
        ).first()

        if self.shipment is None:
            return Response(
                {"errors": [{"message": f"Shipment '{pk}' not found or has no label"}]},
                status=status.HTTP_404_NOT_FOUND,
            )

        self.document = getattr(self.shipment, doc, None)
        self.name = f"{doc}_{self.shipment.tracking_number}.{format}"

        self.preview = "preview" in query_params
        self.attachment = "download" in query_params

        response = super(ShipmentDocs, self).get(request, pk, doc, format, **kwargs)
        response["X-Frame-Options"] = "ALLOWALL"
        return response

    def get_file(self):
        content = base64.b64decode(self.document or "")
        buffer = io.BytesIO()

        if self.preview and "ZPL" in self.shipment.label_type or "":
            width, height, dpmm = (4, 6, 12)

            if "8" in self.shipment.label_type:
                width, height, dpmm = (8, 4, 12)

            _label = lib.failsafe(
                lambda: lib.zpl_to_pdf(
                    self.document,
                    width,
                    height,
                    dpmm=dpmm,
                )
            )

            if _label is not None:
                content = base64.b64decode(_label)
                self.name = self.name.replace("zpl", "pdf")

        buffer.write(content)

        return ContentFile(buffer.getvalue(), name=self.name)


class ShipmentDocumentDownload(APIView):
    throttle_scope = "carrier_request"

    @openapi.extend_schema(
        tags=["Shipments"],
        operation_id=f"{ENDPOINT_ID}document",
        extensions={"x-operationId": "retrieveShipmentDocument"},
        summary="Retrieve a shipment document",
        request=None,
        responses={
            200: ShippingDocument(),
            404: ErrorResponse(),
            500: ErrorResponse(),
        },
    )
    def post(self, request: Request, pk: str, doc: str = "label"):
        """
        Retrieve a shipment document (label or invoice) as base64 encoded content.
        """
        if doc not in ["label", "invoice"]:
            return Response(
                {"errors": [{"message": f"Invalid document type: {doc}"}]},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Build filter based on document type
        filter_kwargs = {"pk": pk, f"{doc}__isnull": False}
        shipment = models.Shipment.access_by(request).filter(**filter_kwargs).first()

        if shipment is None:
            return Response(
                {"errors": [{"message": f"Shipment '{pk}' not found or has no {doc}"}]},
                status=status.HTTP_404_NOT_FOUND,
            )

        document = getattr(shipment, doc)

        # Determine format based on label_type for label, always PDF for invoice
        if doc == "label":
            doc_format = shipment.label_type or "PDF"
        else:
            doc_format = "PDF"

        # Build the GET URL for the document
        doc_url = f"/v1/shipments/{pk}/{doc}.{doc_format.lower()}"

        return Response(
            ShippingDocument(
                {
                    "category": doc,
                    "format": doc_format,
                    "base64": document,
                    "url": doc_url,
                }
            ).data
        )


router.urls.append(path("shipments", ShipmentList.as_view(), name="shipment-list"))
router.urls.append(
    path("shipments/<str:pk>", ShipmentDetails.as_view(), name="shipment-details")
)
router.urls.append(
    path("shipments/<str:pk>/cancel", ShipmentCancel.as_view(), name="shipment-cancel")
)
router.urls.append(
    path("shipments/<str:pk>/rates", ShipmentRates.as_view(), name="shipment-rates")
)
router.urls.append(
    path(
        "shipments/<str:pk>/purchase",
        ShipmentPurchase.as_view(),
        name="shipment-purchase",
    )
)
router.urls.append(
    path(
        "shipments/<str:pk>/erp/<str:action>",
        ShipmentERPAction.as_view(),
        name="shipment-erp-action",
    )
)
router.urls.append(
    path(
        "erp/features",
        ERPFeatures.as_view(),
        name="erp-features",
    )
)
router.urls.append(
    path(
        "erp/print-batches",
        ERPPrintBatches.as_view(),
        name="erp-print-batches",
    )
)
router.urls.append(
    path(
        "erp/print-batches/status",
        ERPPrintBatchStatus.as_view(),
        name="erp-print-batch-status",
    )
)
router.urls.append(
    path(
        "erp/print-batches/<str:name>/release",
        ERPPrintBatchRelease.as_view(),
        name="erp-print-batch-release",
    )
)
router.urls.append(
    path(
        "erp/print-batches/<str:name>/retry",
        ERPPrintBatchRetry.as_view(),
        name="erp-print-batch-retry",
    )
)
router.urls.append(
    path(
        "shipments/<str:pk>/documents/<str:doc>",
        ShipmentDocumentDownload.as_view(),
        name="shipment-document-download",
    )
)
router.urls.append(
    re_path(
        r"^shipments/(?P<pk>\w+)/(?P<doc>[a-z0-9]+)\.(?P<format>[a-z0-9]+)",
        ShipmentDocs.as_view(),
        name="shipment-docs",
    )
)
