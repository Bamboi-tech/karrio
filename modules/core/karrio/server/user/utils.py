import re
import datetime
from urllib.parse import urlsplit
from rest_framework import exceptions
from django.utils.translation import gettext_lazy as _
from django_email_verification.token_utils import default_token_generator
from django_email_verification.confirm import (
    Thread,
    InvalidUserModel,
    EmailMultiAlternatives,
    _get_validated_field,
    render_to_string,
)

from karrio.server.conf import settings
from karrio.server.core.logging import logger


def _is_dashboard_url(url):
    """Whether a value is an http(s) address that the path of a page can follow."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return False

    return (
        parts.scheme in ("http", "https")
        and bool(parts.hostname)
        and not re.search(r"[\s?#]", url)
    )


def get_dashboard_link(page):
    """Return the address of a dashboard page, for the link in an account mail.

    The address comes from the settings only: the `redirect_url` that clients send
    along with their request is accepted but not used.
    """
    dashboard_url = settings.DASHBOARD_URL or ""

    if not _is_dashboard_url(dashboard_url):
        logger.error(
            "DASHBOARD_URL is not set to an http(s) address without a query: "
            "account mails with a link are not sent"
        )
        raise exceptions.APIException(
            _("The email service is not configured."), code="email_not_configured"
        )

    return dashboard_url.rstrip("/") + page


def send_email(user, redirect_url, thread=True, expiry=None, **kwargs):
    try:
        user.save()

        if kwargs.get("custom_salt"):
            default_token_generator.key_salt = kwargs["custom_salt"]

        _expiry = expiry or (datetime.datetime.now() + datetime.timedelta(days=30))
        token, __expiry = default_token_generator.make_token(user, _expiry, kind="MAIL")

        domain = redirect_url
        sender = _get_validated_field("EMAIL_FROM_ADDRESS")
        subject = _get_validated_field("EMAIL_MAIL_SUBJECT")
        mail_plain = _get_validated_field("EMAIL_MAIL_PLAIN")
        mail_html = _get_validated_field("EMAIL_MAIL_HTML")

        args = (
            user,
            token,
            __expiry,
            sender,
            domain,
            subject,
            mail_plain,
            mail_html,
        )
        if thread:
            t = Thread(target=send_email_thread, args=args)
            t.start()
        else:
            send_email_thread(*args)
    except AttributeError:
        raise InvalidUserModel("The user model you provided is invalid")


def send_email_thread(
    user, token, expiry, sender, domain, subject, mail_plain, mail_html
):
    domain += "/" if not domain.endswith("/") else ""
    link = domain + token

    context = {"link": link, "expiry": expiry, "user": user}

    text = render_to_string(mail_plain, context)
    html = render_to_string(mail_html, context)

    msg = EmailMultiAlternatives(subject, text, sender, [user.email])
    msg.attach_alternative(html, "text/html")
    msg.send()
