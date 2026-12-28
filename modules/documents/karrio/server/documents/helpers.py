"""The names a document template can use next to its data."""

import types
import typing
import decimal
import datetime
import jinja2

import karrio.lib as lib
import karrio.server.documents.utils as utils

SIMPLE_TYPES = (
    str,
    bytes,
    int,
    float,
    type(None),
    decimal.Decimal,
    datetime.date,
    datetime.time,
    datetime.timedelta,
    datetime.timezone,
)
LIB_HELPERS = [
    # text and lists
    "join",
    "text",
    "to_slug",
    "to_snake_case",
    "to_list",
    "identity",
    # numbers
    "to_int",
    "to_decimal",
    "to_numeric_decimal",
    "to_money",
    "format_decimal",
    # dates and times
    "fdate",
    "ftime",
    "flocaltime",
    "fdatetime",
    "ftimestamp",
    "fiso_timestamp",
    "to_date",
    "to_next_business_datetime",
    # JSON, query strings and base64
    "to_json",
    "to_dict",
    "to_dict_safe",
    "to_query_string",
    "to_query_unquote",
    "encode_base64",
    "binary_to_base64",
    "decode",
    # addresses
    "to_zip4",
    "to_zip5",
    "to_country_name",
    "to_state_name",
]


class HelperSet(types.SimpleNamespace):
    """A fixed set of helpers under one name.

    Any other name is an undefined value: a template can test for it with
    "is defined", and using it is an error that says which helper is missing.
    """

    def __init__(self, _label: str, **helpers):
        super().__init__(_label=_label, **helpers)

    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)

        return jinja2.StrictUndefined(hint=f"{self._label} has no helper '{name}'")


LIB = HelperSet(
    "lib",
    datetime=HelperSet(
        "lib.datetime",
        date=datetime.date,
        datetime=datetime.datetime,
        time=datetime.time,
        timedelta=datetime.timedelta,
        timezone=datetime.timezone,
    ),
    **{name: getattr(lib, name) for name in LIB_HELPERS},
)
UTILS = HelperSet(
    "utils",
    datetime=utils.datetime,
    date_format=utils.date_format,
    create_barcode=utils.create_barcode,
    generate_code=utils.generate_code,
)


def to_plain(value: typing.Any) -> typing.Any:
    """Copy a value into new dicts, lists and simple values.

    Serializer data keeps its content and loses its extra attributes. A value
    of another type becomes the text that a template would write for it.
    """
    if isinstance(value, dict):
        return {to_plain(key): to_plain(item) for key, item in value.items()}

    if isinstance(value, tuple):
        return tuple(to_plain(item) for item in value)

    if isinstance(value, (list, set, frozenset)):
        return [to_plain(item) for item in value]

    return value if isinstance(value, SIMPLE_TYPES) else str(value)
