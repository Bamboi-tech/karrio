"""Request limits for password resets, email changes and sign-ups."""

import typing
import hashlib
import unicodedata

import rest_framework.exceptions as exceptions
import rest_framework.throttling as throttling


class AccountMailThrottle(throttling.SimpleRateThrottle):
    """Limits the account requests of one client address.

    The scope has a counter of its own: it does not share the ones of the logins,
    the API calls and the carrier requests.
    """

    scope = "account_mail"

    def get_cache_key(self, request, view):
        return self.cache_format % dict(scope=self.scope, ident=self.get_ident(request))


class AccountMailRecipientThrottle(AccountMailThrottle):
    """Limits the account requests for one email address."""

    scope = "account_mail_recipient"

    def __init__(self, email: typing.Optional[str]):
        super().__init__()
        # Same normalization as the forms and Django's lookup of the account.
        self.email = unicodedata.normalize("NFKC", (email or "").strip()).casefold()

    def get_cache_key(self, request, view):
        # Without an email address there is no recipient to count.
        return super().get_cache_key(request, view) if self.email else None

    def get_ident(self, request):
        # The address can be unchecked input: it may not have a UTF-8 encoding.
        return hashlib.sha256(self.email.encode(errors="replace")).hexdigest()


def check_account_mail(request, email: typing.Optional[str]):
    """Count a request that can lead to an account mail, refuse it beyond the limits.

    Callers run it before they look whether an account uses the email address: an
    unknown address counts, and is refused, like a known one. A sign-up counts
    before its form is checked, so with an invalid form and without a mail too.
    """
    for throttle in [AccountMailThrottle(), AccountMailRecipientThrottle(email)]:
        if not throttle.allow_request(request, None):
            raise exceptions.Throttled(wait=throttle.wait())
