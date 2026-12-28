import json
import types
import base64
from unittest import mock

from django.urls import reverse
from django.contrib.auth import get_user_model
from rest_framework import exceptions, status
from rest_framework.test import APIClient

import karrio.server.graph.utils as graph_utils
import karrio.server.core.permissions as permissions
import karrio.server.documents.views.templates as views
from karrio.server.user.models import Token
from karrio.server.core.tests import APITestCase
from karrio.server.graph.tests.base import GraphTestCase
from karrio.server.documents.models import DocumentTemplate


class TestDocumentPermissionsREST(APITestCase):
    @classmethod
    def setUpTestData(cls) -> None:
        super().setUpTestData()
        cls.member = get_user_model().objects.create_user("member@example.com", "test")
        cls.member_token = Token.objects.create(user=cls.member, test_mode=True)
        cls.template = DocumentTemplate.objects.create(
            **TEMPLATE_DATA, created_by=cls.member
        )

    def setUp(self) -> None:
        super().setUp()
        self.list_url = reverse("karrio.server.documents:document-template-list")
        self.details_url = reverse(
            "karrio.server.documents:document-template-details",
            kwargs=dict(pk=self.template.pk),
        )
        self.generate_url = reverse("karrio.server.documents:document-generator")

    def clients(self) -> dict:
        """A client for each kind of login of the same user, without staff rights."""
        key = self.member_token.key
        basic = base64.b64encode(f"{key}:".encode()).decode()
        clients = {name: APIClient() for name in ["token", "basic", "jwt", "session"]}
        clients["token"].credentials(HTTP_AUTHORIZATION=f"Token {key}")
        clients["basic"].credentials(HTTP_AUTHORIZATION=f"Basic {basic}")
        clients["jwt"].credentials(
            HTTP_AUTHORIZATION=f"Bearer {self.getJWTToken('member@example.com', 'test')}"
        )
        clients["session"].force_login(self.member)

        return clients

    def assertRefused(self, response):
        self.assertEqual(response.status_code, status.HTTP_403_FORBIDDEN)
        self.assertListEqual(
            [error["code"] for error in json.loads(response.content)["errors"]],
            ["permission_denied"],
        )

    def test_every_user_renders_a_stored_template(self):
        for name, client in self.clients().items():
            with self.subTest(login=name):
                response = client.post(
                    self.generate_url,
                    dict(template_id=self.template.pk, data=dict(title="Test")),
                )

                self.assertEqual(response.status_code, status.HTTP_201_CREATED)
                self.assertTrue(json.loads(response.content)["doc_file"])

    def test_template_text_in_the_request_needs_a_staff_user(self):
        requests = {
            "template": dict(template="<p>Test</p>"),
            "template and prefetch": dict(template="<p>Test</p>", options=PREFETCH),
            "prefetch": dict(template_id=self.template.pk, options=PREFETCH),
        }

        for name, client in self.clients().items():
            for source, data in requests.items():
                with self.subTest(login=name, source=source):
                    self.assertRefused(client.post(self.generate_url, data))

        for source, data in requests.items():
            with self.subTest(login="staff", source=source):
                response = self.client.post(self.generate_url, data)

                self.assertEqual(response.status_code, status.HTTP_201_CREATED)

    def test_stored_template_goes_before_template_text(self):
        """Test that the text next to a template id is not rendered"""
        client = self.clients()["token"]

        with mock.patch.object(views.generator.Documents, "generate") as generate:
            generate.return_value.getvalue.return_value = b"%PDF"
            response = client.post(
                self.generate_url,
                dict(template_id=self.template.pk, template="<p>Other</p>"),
            )

        self.assertEqual(response.status_code, status.HTTP_201_CREATED)
        self.assertEqual(generate.call_args.args, (TEMPLATE_DATA["template"],))

    def test_every_user_reads_templates(self):
        for name, client in self.clients().items():
            with self.subTest(login=name):
                results = json.loads(client.get(self.list_url).content)["results"]
                template = json.loads(client.get(self.details_url).content)

                self.assertListEqual([_["id"] for _ in results], [self.template.pk])
                self.assertEqual(template["template"], TEMPLATE_DATA["template"])

    def test_template_changes_need_a_staff_user(self):
        for name, client in self.clients().items():
            with self.subTest(login=name):
                self.assertRefused(client.post(self.list_url, NEW_TEMPLATE_DATA))
                self.assertRefused(client.patch(self.details_url, dict(name="New")))
                self.assertRefused(client.delete(self.details_url))

        self.assertListEqual(
            list(DocumentTemplate.objects.values_list("name", flat=True)),
            [TEMPLATE_DATA["name"]],
        )

    def test_requests_without_a_login(self):
        client = APIClient()

        for response in [
            client.get(self.list_url),
            client.post(self.list_url, NEW_TEMPLATE_DATA),
            client.delete(self.details_url),
            client.post(self.generate_url, dict(template="<p>Test</p>")),
        ]:
            self.assertEqual(response.status_code, status.HTTP_401_UNAUTHORIZED)

    def test_views_keep_the_default_permissions(self):
        for view in [
            views.DocumentTemplateList,
            views.DocumentTemplateDetail,
            views.DocumentGenerator,
        ]:
            with self.subTest(view=view.__name__):
                self.assertIn(permissions.AllowEnabledAPI, view.permission_classes)


class TestStaffUsers(APITestCase):
    def test_rest_and_graphql_agree(self):
        """Test the users that can make changes, also when the staff value is not set"""
        change = graph_utils.staff_required(lambda info: "changed")

        for user, expected in [
            (types.SimpleNamespace(is_staff=True), True),
            (types.SimpleNamespace(is_staff=False), False),
            (types.SimpleNamespace(is_staff=None), False),
            (types.SimpleNamespace(), False),
            (None, False),
        ]:
            with self.subTest(user=user):
                request = types.SimpleNamespace(user=user, method="POST")
                info = types.SimpleNamespace(
                    context=types.SimpleNamespace(request=request)
                )

                self.assertIs(
                    permissions.IsStaffOrReadOnly().has_permission(request, None),
                    expected,
                )

                if expected:
                    self.assertEqual(change(info), "changed")
                    continue

                with self.assertRaises(exceptions.PermissionDenied):
                    change(info)


class TestDocumentPermissionsGraphQL(GraphTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.member = get_user_model().objects.create_user("member@example.com", "test")
        self.template = DocumentTemplate.objects.create(
            **TEMPLATE_DATA, created_by=self.member
        )
        token = Token.objects.create(user=self.member, test_mode=True)
        self.client.credentials(HTTP_AUTHORIZATION=f"Token {token.key}")

    def test_every_user_reads_templates(self):
        response = self.query(
            "{ document_templates { edges { node { id template } } } }"
        )

        self.assertResponseNoErrors(response)
        self.assertListEqual(
            response.data["data"]["document_templates"]["edges"],
            [dict(node=dict(id=self.template.pk, template=TEMPLATE_DATA["template"]))],
        )

    def test_template_changes_need_a_staff_user(self):
        mutations = {
            "create_document_template": (
                "CreateDocumentTemplateMutationInput",
                NEW_TEMPLATE_DATA,
            ),
            "update_document_template": (
                "UpdateDocumentTemplateMutationInput",
                dict(id=self.template.pk, name="New"),
            ),
            "delete_document_template": (
                "DeleteMutationInput",
                dict(id=self.template.pk),
            ),
        }

        for name, (input_type, data) in mutations.items():
            with self.subTest(mutation=name):
                response = self.query(
                    "mutation change($data: %s!) { %s(input: $data) { errors { field } } }"
                    % (input_type, name),
                    operation_name="change",
                    variables=dict(data=data),
                )

                self.assertEqual(response.status_code, status.HTTP_200_OK)
                self.assertListEqual(
                    [error["code"] for error in response.data["errors"]],
                    ["permission_denied"],
                )

        self.assertListEqual(
            list(DocumentTemplate.objects.values_list("name", flat=True)),
            [TEMPLATE_DATA["name"]],
        )


# Test Data and Fixtures
TEMPLATE_DATA = {
    "name": "Test Template",
    "slug": "test_template",
    "template": "<p>{{ data.title }}</p>",
    "related_object": "other",
}
NEW_TEMPLATE_DATA = {
    "name": "New Template",
    "slug": "new_template",
    "template": "<p>New</p>",
}
PREFETCH = {"prefetch": {"title": "{{ lib.text('a', 'b') }}"}}
