"""Request limits for account mails (password reset, email change, sign-up)."""

import hashlib
import unicodedata

import rest_framework.exceptions as exceptions
import rest_framework.throttling as throttling


class AccountMailThrottle(throttling.SimpleRateThrottle):
    """Limits the account mails one client address can request.

    The scope has a counter of its own: it does not share the ones of the logins,
    the API calls and the carrier requests.
    """

    scope = "account_mail"

    def get_cache_key(self, request, view):
        return self.cache_format % dict(
            scope=self.scope, ident=self.get_ident(request)
        )


class AccountMailRecipientThrottle(AccountMailThrottle):
    """Limits the account mails that can be requested for one email address."""

    scope = "account_mail_recipient"

    def __init__(self, email: str):
        super().__init__()
        self.email = email

    def get_ident(self, request):
        # Same normalization as Django's lookup of the account.
        email = unicodedata.normalize("NFKC", self.email).casefold()

        return hashlib.sha256(email.encode()).hexdigest()


def check_account_mail(request, email: str):
    """Count a request for an account mail and refuse it beyond the limits.

    Runs before the account lookup: an unknown email address counts, and is
    refused, like a known one.
    """
    for throttle in [AccountMailThrottle(), AccountMailRecipientThrottle(email)]:
        if not throttle.allow_request(request, None):
            raise exceptions.Throttled(wait=throttle.wait())
