import urllib.parse
import django.forms as forms
import django.contrib.auth.forms as auth
import django.core.exceptions as exceptions
import django.contrib.auth.tokens as tokens
import django_email_verification.confirm as confirm

import karrio.server.conf as conf
import karrio.server.user.forms as user_forms
import karrio.server.user.utils as user_utils
from karrio.server.core.logging import logger


class UserRegistrationForm(user_forms.SignUpForm):
    pass


class PasswordChangeForm(auth.PasswordChangeForm):
    def __init__(self, user=None, *args, **kwargs):
        super().__init__(user, *args, **kwargs)


class ConfirmPasswordResetForm(auth.SetPasswordForm):
    uid = forms.CharField(required=True, max_length=100)
    token = forms.CharField(required=True, max_length=100)

    def __init__(self, user=None, *args, **kwargs):
        super().__init__(user, *args, **kwargs)

    def clean_token(self):
        token = self.cleaned_data["token"]
        valid_link = tokens.default_token_generator.check_token(self.user, token)

        if not valid_link:
            raise exceptions.ValidationError("invalid or expired url token")


class EmailChangeRequestForm(forms.Form):
    email = forms.EmailField()


class ResetPasswordRequestForm(auth.PasswordResetForm):
    redirect_url = forms.URLField()
    from_email = confirm._get_validated_field("EMAIL_FROM_ADDRESS")

    def clean_redirect_url(self):
        # The link of the mail comes from the settings.
        return user_utils.get_dashboard_link("/password/reset")

    def save(self, **kwargs):
        redirect_url = self.cleaned_data["redirect_url"]

        try:
            super().save(
                **{
                    **kwargs,
                    "extra_email_context": dict(
                        app_name=conf.settings.app_name,
                        redirect_url=redirect_url,
                    ),
                    # The site named in the subject of the mail.
                    "domain_override": urllib.parse.urlsplit(redirect_url).netloc,
                    "email_template_name": "karrio/password_reset_email.html",
                    "from_email": self.from_email,
                }
            )
        except Exception as e:
            logger.error("Password reset email failed", error=str(e))
            raise exceptions.ValidationError(
                "An error occurred while sending the email"
            )
