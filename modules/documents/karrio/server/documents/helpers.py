"""The names a document template can use next to its data."""

import enum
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
    # query strings and base64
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

    def __repr__(self) -> str:
        return f"{self._label} helpers"

    __str__ = __repr__


def to_plain(value: typing.Any) -> typing.Any:
    """Copy a value into new dicts, lists and simple values.

    Serializer data keeps its content and loses its extra attributes. An enum
    becomes its value, another object its text, or its type name if it has none.
    """
    if isinstance(value, dict):
        return {to_plain(key): to_plain(item) for key, item in value.items()}

    if isinstance(value, tuple):
        return tuple(to_plain(item) for item in value)

    if isinstance(value, (list, set, frozenset)):
        return [to_plain(item) for item in value]

    if isinstance(value, enum.Enum):
        return to_plain(value.value)

    if isinstance(value, SIMPLE_TYPES):
        return value

    has_text = type(value).__str__ is not object.__str__
    return str(value) if has_text else type(value).__name__


def to_json(value: typing.Any) -> str:
    return lib.to_json(to_plain(value))


def to_dict(value: typing.Any, clear_empty: bool = None) -> typing.Any:
    if isinstance(value, (str, bytes)):
        return lib.to_dict(value, clear_empty=clear_empty)

    # The list keeps an object that becomes text from being read as JSON.
    return lib.to_dict([to_plain(value)], clear_empty=clear_empty)[0]


def to_dict_safe(response: typing.Any) -> dict:
    return lib.to_dict_safe(to_plain(response))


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
    to_json=to_json,
    to_dict=to_dict,
    to_dict_safe=to_dict_safe,
    **{name: getattr(lib, name) for name in LIB_HELPERS},
)
UTILS = HelperSet(
    "utils",
    datetime=utils.datetime,
    date_format=utils.date_format,
    create_barcode=utils.create_barcode,
    generate_code=utils.generate_code,
)
