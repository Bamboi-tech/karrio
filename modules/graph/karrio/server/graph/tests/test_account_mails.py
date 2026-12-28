"""Links in account mails, and the limits on requesting such a mail."""

import re
from unittest import mock

from django.contrib.auth import get_user_model
from django.core import mail
from django.core.cache import cache
from django.test import override_settings
from rest_framework.renderers import JSONRenderer
from rest_framework.throttling import SimpleRateThrottle

from karrio.server.core.logging import logger
from karrio.server.graph.tests.base import GraphTestCase

User = get_user_model()

MAILS_PER_CLIENT = 10
MAILS_PER_RECIPIENT = 5

# Values of DASHBOARD_URL that are no address a page can be added to.
INCOMPLETE_DASHBOARD_URLS = [
    "",
    None,
    "app.example.com",
    "ftp://app.example.com",
    "https://",
    "http://",
    "https:///base",
    "https://:443",
    "https://[app.example.com",
    "https:// app.example.com",
    "https://app.example.com\n",
    "https://app.example.com?x=1",
    "https://app.example.com?",
    "https://app.example.com#x",
]


class InlineThread:
    """Runs the target in the test itself, so its mail is in the outbox."""

    def __init__(self, target, args=()):
        self.start = lambda: target(*args)


@override_settings(
    DASHBOARD_URL="https://app.example.com",
    EMAIL_ENABLED=True,
    ALLOW_SIGNUP=True,
)
class AccountMailTestCase(GraphTestCase):
    @classmethod
    def setUpTestData(cls):
        super().setUpTestData()
        cls.reset_user = User.objects.create_user("known@example.com", "test")

    def setUp(self):
        super().setUp()
        cache.clear()
        self.addCleanup(cache.clear)

        thread = mock.patch("karrio.server.user.utils.Thread", InlineThread)
        thread.start()
        self.addCleanup(thread.stop)

    def request_password_reset(
        self,
        email="known@example.com",
        redirect_url="https://app.example.com/password/reset",
    ):
        return self.query(
            """
            mutation request_password_reset($data: RequestPasswordResetMutationInput!) {
              request_password_reset(input: $data) {
                email
                redirect_url
              }
            }
            """,
            operation_name="request_password_reset",
            variables=dict(data=dict(email=email, redirect_url=redirect_url)),
        )

    def request_email_change(
        self,
        email="changed@example.com",
        redirect_url="https://app.example.com/email/change",
    ):
        return self.query(
            """
            mutation request_email_change($data: RequestEmailChangeMutationInput!) {
              request_email_change(input: $data) {
                user {
                  email
                }
              }
            }
            """,
            operation_name="request_email_change",
            variables=dict(
                data=dict(email=email, password="test", redirect_url=redirect_url)
            ),
        )

    def register_user(
        self,
        email="signup@example.com",
        redirect_url="https://app.example.com/email",
    ):
        return self.query(
            """
            mutation register_user($data: RegisterUserMutationInput!) {
              register_user(input: $data) {
                user {
                  email
                }
              }
            }
            """,
            operation_name="register_user",
            variables=dict(
                data=dict(
                    email=email,
                    full_name="Sign Up",
                    password1="TestPassword123!",
                    password2="TestPassword123!",
                    redirect_url=redirect_url,
                )
            ),
        )

    def set_client(self, address, proxy=None):
        """Send the next requests from an address, as the proxy passes it on."""
        self.client.credentials(
            HTTP_AUTHORIZATION="Token " + self.token.key,
            REMOTE_ADDR=proxy or address,
            **({"HTTP_X_FORWARDED_FOR": address} if proxy else {}),
        )

    def assertFormError(self, response):
        """The form of the sign-up refused the email address."""
        self.assertIsNotNone(response.data.get("errors"), response.data)
        self.assertRegex(response.data["errors"][0]["message"], r"^email: ")
        self.assertNotIn("status_code", response.data["errors"][0])

    def assertLimited(self, response):
        self.assertIsNotNone(response.data.get("errors"), response.data)
        self.assertEqual(response.data["errors"][0].get("status_code"), 429)


class TestAccountMailLinks(AccountMailTestCase):
    def assertLinks(self, pattern):
        """One mail was sent, and every address in it matches the pattern."""
        self.assertEqual(len(mail.outbox), 1)
        message = mail.outbox.pop()
        parts = [message.body, *[html for html, _ in message.alternatives]]
        links = [
            _ for part in parts for _ in re.findall(r"[^\s\"<>]+://[^\s\"<]+", part)
        ]

        self.assertTrue(links)
        for link in links:
            self.assertRegex(link, pattern)
        self.assertNotIn("other.example.org", str(message.message()))

        return links

    def test_links_use_the_dashboard_address(self):
        for origin in ["https://app.example.com", "https://other.example.org"]:
            for dashboard_url in [
                "https://app.example.com",
                "https://app.example.com/",
            ]:
                with self.subTest(origin=origin, dashboard_url=dashboard_url):
                    cache.clear()
                    User.objects.filter(email="signup@example.com").delete()

                    with override_settings(DASHBOARD_URL=dashboard_url):
                        self.assertResponseNoErrors(
                            self.request_password_reset(
                                redirect_url=f"{origin}/password/reset"
                            )
                        )
                        self.assertLinks(
                            r"^https://app\.example\.com/password/reset"
                            r"\?uidb64=[\w-]+&token=[\w-]+$"
                        )

                        self.assertResponseNoErrors(
                            self.request_email_change(
                                redirect_url=f"{origin}/email/change"
                            )
                        )
                        self.assertLinks(
                            r"^https://app\.example\.com/email/change\?token=[\w.-]+$"
                        )

                        self.assertResponseNoErrors(
                            self.register_user(redirect_url=f"{origin}/email")
                        )
                        self.assertLinks(r"^https://app\.example\.com/email/[\w.=-]+$")

    def test_dashboard_address_with_a_base_path(self):
        for dashboard_url in [
            "https://app.example.com/base",
            "https://app.example.com/base/",
        ]:
            with self.subTest(dashboard_url=dashboard_url):
                with override_settings(DASHBOARD_URL=dashboard_url):
                    self.assertResponseNoErrors(self.request_password_reset())

                self.assertEqual(
                    mail.outbox[0].subject, "Password reset on app.example.com"
                )
                self.assertLinks(r"^https://app\.example\.com/base/password/reset\?")

    def test_reset_subject_names_the_dashboard(self):
        self.assertResponseNoErrors(self.request_password_reset())

        self.assertEqual(mail.outbox[0].subject, "Password reset on app.example.com")

    def test_reset_link_sets_a_new_password(self):
        self.request_password_reset(redirect_url="https://other.example.org/reset")
        link = self.assertLinks(r"^https://app\.example\.com/password/reset\?")[0]
        uid, token = re.search(r"uidb64=(.+)&token=(.+)$", link).groups()

        response = self.query(
            """
            mutation confirm_password_reset($data: ConfirmPasswordResetMutationInput!) {
              confirm_password_reset(input: $data) {
                user {
                  email
                }
              }
            }
            """,
            operation_name="confirm_password_reset",
            variables=dict(
                data=dict(
                    uid=uid,
                    token=token,
                    new_password1="NewPassword123!",
                    new_password2="NewPassword123!",
                )
            ),
        )

        self.assertResponseNoErrors(response)
        self.reset_user.refresh_from_db()
        self.assertTrue(self.reset_user.check_password("NewPassword123!"))

    def test_no_mail_without_a_dashboard_address(self):
        records = []
        sink = logger.add(records.append, format="{message}")
        self.addCleanup(logger.remove, sink)

        for dashboard_url in INCOMPLETE_DASHBOARD_URLS:
            for name, request in [
                ("password_reset", self.request_password_reset),
                ("email_change", self.request_email_change),
                ("sign_up", self.register_user),
            ]:
                with self.subTest(mail=name, dashboard_url=dashboard_url):
                    records.clear()
                    cache.clear()

                    with override_settings(DASHBOARD_URL=dashboard_url):
                        known = request("known@example.com")
                        unknown = request("unknown@example.com")

                    self.assertIsNotNone(known.data.get("errors"), known.data)
                    self.assertEqual(known.data, unknown.data)
                    self.assertEqual(mail.outbox, [])
                    self.assertEqual(
                        len([_ for _ in records if _.startswith("DASHBOARD_URL ")]), 2
                    )

        self.assertFalse(User.objects.filter(email="unknown@example.com").exists())

    def test_email_change_uses_the_cleaned_address(self):
        self.assertResponseNoErrors(self.request_email_change("  new@example.com\t"))

        self.assertEqual(mail.outbox[0].to, ["new@example.com"])
        link = self.assertLinks(r"^https://app\.example\.com/email/change\?token=")[0]
        response = self.query(
            """
            mutation confirm_email_change($data: ConfirmEmailChangeMutationInput!) {
              confirm_email_change(input: $data) {
                user {
                  email
                }
              }
            }
            """,
            operation_name="confirm_email_change",
            variables=dict(data=dict(token=link.split("token=")[1])),
        )

        self.assertResponseNoErrors(response)
        self.assertEqual(
            response.data["data"]["confirm_email_change"]["user"]["email"],
            "new@example.com",
        )

    def test_email_change_needs_one_email_address(self):
        for email in [
            "",
            "   ",
            "new",
            "new@",
            "new@example.com, other@example.com",
            "new@example.com\nother@example.com",
            "New <new@example.com>",
        ]:
            with self.subTest(email=email):
                response = self.request_email_change(email)

                self.assertIsNotNone(response.data.get("errors"), response.data)
                self.assertEqual(response.data["errors"][0].get("status_code"), 400)
                self.assertIn("email", response.data["errors"][0]["message"])
                self.assertEqual(mail.outbox, [])

    def test_sign_up_without_mail_needs_no_dashboard_address(self):
        with override_settings(DASHBOARD_URL="", EMAIL_ENABLED=False):
            self.assertResponseNoErrors(self.register_user())

        self.assertTrue(User.objects.filter(email="signup@example.com").exists())
        self.assertEqual(mail.outbox, [])


class TestAccountMailLimits(AccountMailTestCase):
    def test_mails_per_recipient(self):
        for index in range(MAILS_PER_RECIPIENT):
            self.set_client(f"192.0.2.{index}")
            self.assertResponseNoErrors(self.request_password_reset())

        self.set_client("192.0.2.100")
        self.assertLimited(self.request_password_reset())
        self.assertLimited(self.request_password_reset("KNOWN@example.com"))
        self.assertLimited(self.request_email_change("known@example.com"))
        self.assertEqual(len(mail.outbox), MAILS_PER_RECIPIENT)

        self.assertResponseNoErrors(self.request_password_reset("other@example.com"))

    def test_mails_per_client(self):
        """All kinds of account mails count together for one visitor."""
        requests = [
            self.request_password_reset,
            self.request_email_change,
            self.register_user,
        ]
        self.set_client("192.0.2.1")

        for index in range(MAILS_PER_CLIENT):
            self.assertResponseNoErrors(
                requests[index % len(requests)](f"user{index}@example.com")
            )

        mail.outbox.clear()
        for request in requests:
            self.assertLimited(request("one-more@example.com"))
        self.assertEqual(mail.outbox, [])
        self.assertFalse(User.objects.filter(email="one-more@example.com").exists())

        self.set_client("192.0.2.2")
        self.assertResponseNoErrors(self.request_password_reset())
        self.assertEqual(len(mail.outbox), 1)

    def test_visitors_behind_the_proxy_are_counted_apart(self):
        self.set_client("192.0.2.1", proxy="10.0.0.2")
        for index in range(MAILS_PER_CLIENT):
            self.assertResponseNoErrors(
                self.request_password_reset(f"user{index}@example.com")
            )
        self.assertLimited(self.request_password_reset())

        self.set_client("192.0.2.2", proxy="10.0.0.2")
        self.assertResponseNoErrors(self.request_password_reset())

    def test_limit_leaves_logins_and_api_calls_alone(self):
        def anonymous(method, path, data=None):
            self.client.credentials(REMOTE_ADDR="192.0.2.1")
            return getattr(self.client, method)(path, data).status_code

        login = dict(email="known@example.com", password="test")

        self.set_client("192.0.2.1")
        for index in range(MAILS_PER_CLIENT):
            self.request_password_reset(f"user{index}@example.com")
        self.assertLimited(self.request_password_reset())

        self.assertEqual(anonymous("post", "/api/token", login), 201)
        self.set_client("192.0.2.1")
        self.assertEqual(self.client.get("/v1/shipments").status_code, 200)

        # The other way around: a visitor at the API limit can still ask.
        cache.clear()
        with mock.patch.dict(SimpleRateThrottle.THROTTLE_RATES, anon="1/minute"):
            anonymous("post", "/api/token", login)
            self.assertEqual(anonymous("post", "/api/token", login), 429)
            self.assertResponseNoErrors(self.request_password_reset())

    def test_limits_end_after_an_hour(self):
        now = mock.Mock(return_value=1_000_000.0)

        with mock.patch.object(SimpleRateThrottle, "timer", now):
            for _ in range(MAILS_PER_RECIPIENT):
                self.assertResponseNoErrors(self.request_password_reset())
            self.assertLimited(self.request_password_reset())

            now.return_value += 3601
            self.assertResponseNoErrors(self.request_password_reset())

    def test_unknown_account_gets_the_same_answers(self):
        def answers(email, address):
            self.set_client(address)
            return [
                str(self.request_password_reset(email).data).replace(email, "EMAIL")
                for _ in range(MAILS_PER_RECIPIENT + 1)
            ]

        known = answers("known@example.com", "192.0.2.1")
        unknown = answers("unknown@example.com", "192.0.2.2")

        self.assertEqual(known, unknown)
        self.assertEqual(len(set(known)), 2)
        self.assertEqual(
            {recipient for message in mail.outbox for recipient in message.to},
            {"known@example.com"},
        )

    def test_spaces_around_an_address_make_no_difference(self):
        for index in range(MAILS_PER_RECIPIENT):
            self.assertResponseNoErrors(
                self.request_email_change(" " * index + "changed@example.com")
            )

        for email in [" " * 6 + "changed@example.com", "changed@example.com "]:
            self.assertLimited(self.request_email_change(email))
            self.assertLimited(self.register_user(email))
        self.assertEqual(len(mail.outbox), MAILS_PER_RECIPIENT)

    def test_sign_ups_for_an_existing_account_count(self):
        for email_enabled in [True, False]:
            with self.subTest(email_enabled=email_enabled):
                cache.clear()

                with override_settings(EMAIL_ENABLED=email_enabled):
                    for index in range(MAILS_PER_RECIPIENT):
                        self.set_client(f"192.0.2.{index}")
                        self.assertFormError(self.register_user("known@example.com"))

                    self.set_client("192.0.2.100")
                    self.assertLimited(self.register_user("known@example.com"))

    def test_sign_ups_with_an_invalid_form_count_for_the_client(self):
        self.set_client("192.0.2.1")
        for index in range(MAILS_PER_CLIENT):
            self.assertFormError(self.register_user(f"no-address-{index}"))

        self.assertLimited(self.register_user())
        self.assertFalse(User.objects.filter(email="signup@example.com").exists())

        self.set_client("192.0.2.2")
        self.assertResponseNoErrors(self.register_user())

    def test_sign_up_with_an_odd_address_gets_the_form_errors(self):
        for email in ["", "  ", "no-address", "\ud800@example.com", "a" * 5000]:
            # Escaped JSON, to send a character that has no UTF-8 encoding.
            with self.subTest(email=ascii(email[:20])):
                with mock.patch.object(JSONRenderer, "ensure_ascii", True):
                    self.assertFormError(self.register_user(email))

        # Without an address there is no recipient to count.
        for index in range(MAILS_PER_RECIPIENT + 1):
            self.set_client(f"192.0.2.{index}")
            self.assertFormError(self.register_user(""))

    def test_refused_sign_up_is_logged_at_info_level(self):
        for index in range(MAILS_PER_CLIENT):
            self.request_password_reset(f"user{index}@example.com")

        records = []
        sink = logger.add(lambda message: records.append(message.record), level=0)
        self.addCleanup(logger.remove, sink)
        self.assertLimited(self.register_user())

        refusals = [_ for _ in records if "registration" in _["message"]]
        self.assertEqual([_["level"].name for _ in refusals], ["INFO"])
        self.assertIsNone(refusals[0]["exception"])
