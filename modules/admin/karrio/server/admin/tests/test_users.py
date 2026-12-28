"""The mail a user gets when an administrator creates the account."""

import re
from unittest import mock

from django.contrib.auth import get_user_model
from django.core import mail
from django.test import override_settings

from karrio.server.admin.tests.base import AdminGraphTestCase

User = get_user_model()


@override_settings(
    DASHBOARD_URL="https://app.example.com", EMAIL_ENABLED=True, ALLOW_SIGNUP=True
)
class TestAdminCreateUserMail(AdminGraphTestCase):
    def create_user(self, **data):
        # The mail is sent from a thread: run its target in the test itself.
        with mock.patch("karrio.server.user.utils.Thread") as thread:
            thread.side_effect = lambda target, args: mock.Mock(
                start=lambda: target(*args)
            )

            return self.query(
                """
                mutation create_user($data: CreateUserMutationInput!) {
                  create_user(input: $data) {
                    user {
                      email
                    }
                  }
                }
                """,
                operation_name="create_user",
                variables=dict(
                    data=dict(
                        email="created@example.com",
                        password1="TestPassword123!",
                        password2="TestPassword123!",
                        **data,
                    )
                ),
            )

    def test_link_uses_the_dashboard_address(self):
        for data in [
            dict(redirect_url="https://app.example.com/email"),
            dict(redirect_url="https://other.example.org/email"),
            dict(),
        ]:
            with self.subTest(**data):
                User.objects.filter(email="created@example.com").delete()
                mail.outbox.clear()

                self.assertResponseNoErrors(self.create_user(**data))

                self.assertEqual(len(mail.outbox), 1)
                message = mail.outbox[0]
                for part in [message.body, message.alternatives[0][0]]:
                    links = re.findall(r"https?://[^\s\"<]+", part)
                    self.assertTrue(links)
                    for link in links:
                        self.assertRegex(
                            link, r"^https://app\.example\.com/email/[\w.=-]+$"
                        )

    @override_settings(DASHBOARD_URL="")
    def test_no_mail_without_a_dashboard_address(self):
        response = self.create_user(redirect_url="https://app.example.com/email")

        self.assertIsNotNone(response.data.get("errors"))
        self.assertEqual(mail.outbox, [])
        self.assertFalse(User.objects.filter(email="created@example.com").exists())

    @override_settings(DASHBOARD_URL="", EMAIL_ENABLED=False)
    def test_user_without_mail_needs_no_dashboard_address(self):
        self.assertResponseNoErrors(self.create_user())
        self.assertEqual(mail.outbox, [])
