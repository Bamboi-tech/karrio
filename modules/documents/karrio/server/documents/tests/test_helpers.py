import enum
import types
import datetime
from unittest import mock

import jinja2
import jinja2.sandbox
import weasyprint

import karrio.lib as lib
import karrio.server.manager.models as manager_models
import karrio.server.orders.models as order_models
import karrio.server.documents.utils as utils
import karrio.server.documents.generator as generator
from karrio.server.core.logging import logger
from karrio.server.core.tests import APITestCase

DATE_TYPES = {
    datetime.date,
    datetime.datetime,
    datetime.time,
    datetime.timedelta,
    datetime.timezone,
}
VALUE_TYPES = {str, bytes, int, float, bool, type(None), *DATE_TYPES}
# The functions Jinja itself adds to every template.
JINJA_NAMES = set(jinja2.sandbox.SandboxedEnvironment().globals)


def render(template: str, **kwargs) -> str:
    """Render a template and return the HTML that goes to the PDF writer."""
    with mock.patch.object(weasyprint, "HTML") as html:
        generator.Documents.generate(template, **kwargs)

    return html.call_args.kwargs["string"]


def render_values(expressions: list) -> dict:
    """Evaluate template expressions and return the values before formatting."""
    values = {}

    def keep(index, value):
        values[expressions[index]] = value
        return ""

    with mock.patch.dict(generator.SANDBOXED_ENV.globals, keep=keep):
        render("".join("{{ keep(%d, %s) }}" % item for item in enumerate(expressions)))

    return values


def template_contexts(**kwargs) -> list:
    """The names and values that a prefetch value and a page are rendered with."""
    contexts = []

    @jinja2.pass_context
    def keep(context):
        contexts.append(
            {
                name: value
                for name, value in context.get_all().items()
                if name not in {*JINJA_NAMES, "keep"}
            }
        )
        return ""

    with mock.patch.dict(generator.SANDBOXED_ENV.globals, keep=keep):
        render("{{ keep() }}", options={"prefetch": {"key": "{{ keep() }}"}}, **kwargs)

    return contexts


def other_values(value, path: str, helpers: list) -> list:
    """Follow every public name, key and item from a value.

    Returns the paths that lead to something else than plain data, a date type,
    a set of helpers or one of the listed helper functions.
    """
    found, seen, queue = [], [], [(value, path)]

    while queue:
        value, path = queue.pop()

        if type(value) in VALUE_TYPES or any(value is _ for _ in seen):
            continue

        seen.append(value)

        if type(value) is dict:
            queue += [(item, f"{path}.{key}") for key, item in value.items()]
        elif type(value) in (list, tuple):
            queue += [(item, f"{path}[{index}]") for index, item in enumerate(value)]
        elif isinstance(value, type) and value in DATE_TYPES:
            continue
        elif isinstance(value, types.SimpleNamespace) or any(
            value is _ for _ in helpers
        ):
            queue += [
                (generator.SANDBOXED_ENV.getattr(value, name), f"{path}.{name}")
                for name in dir(value)
                if not name.startswith("_")
            ]
        else:
            found.append(f"{path}: {type(value).__name__} {str(value)[:60]}")

    return found


class TestTemplateContext(APITestCase):
    def setUp(self) -> None:
        super().setUp()
        self.shipment = manager_models.Shipment.objects.create(
            **SHIPMENT_DATA, created_by=self.user
        )
        self.order = order_models.Order.objects.create(
            **ORDER_DATA, created_by=self.user
        )
        self.order.shipments.add(self.shipment)

    def test_context_leads_to_plain_values_and_listed_helpers(self):
        """Test every public name a template can follow, for each kind of document"""
        helpers = list(render_values(HELPERS).values())
        documents = {
            "shipment": dict(
                related_object="shipment", data={"shipments": self.shipment.id}
            ),
            "order": dict(related_object="order", data={"orders": self.order.id}),
            "sample shipment": dict(
                related_object="shipment", data={"shipments": "sample"}
            ),
            "sample order": dict(related_object="order", data={"orders": "sample"}),
            "other": dict(
                data={"items": [{"sku": "A"}]}, metadata={"doc_type": "invoice"}
            ),
        }

        for name, document in documents.items():
            with self.subTest(document=name):
                contexts = template_contexts(**document)

                self.assertEqual(len(contexts), 2)
                self.assertListEqual(
                    [
                        found
                        for context in contexts
                        for key, value in context.items()
                        for found in other_values(value, key, helpers)
                    ],
                    [],
                )

    def test_helper_results_are_plain_values(self):
        """Test the value that every listed helper returns"""
        self.assertListEqual(
            [
                found
                for expression, value in render_values(list(EXAMPLES)).items()
                for found in other_values(value, expression, [])
            ],
            [],
        )

    def test_environment_adds_the_jinja_functions_only(self):
        self.assertIsInstance(
            generator.SANDBOXED_ENV, jinja2.sandbox.SandboxedEnvironment
        )
        self.assertSetEqual(set(generator.SANDBOXED_ENV.globals), JINJA_NAMES)

    def test_units_start_the_same_for_every_document(self):
        """Test that a template that edits the units leaves other documents alone"""
        self.addCleanup(generator.UNITS.pop, "added", None)
        self.addCleanup(generator.UNITS["CountryISO"].pop, "added", None)
        render(
            "{% set _ = units.update({'added': 1}) %}"
            "{% set _ = units.CountryISO.update({'added': 1}) %}"
        )

        self.assertEqual(
            render(
                "{{ units.added }}|{{ units.CountryISO.added }}|{{ units.CountryISO.CA }}"
            ),
            "||124",
        )


class TestTemplateHelpers(APITestCase):
    def test_helpers_format_values(self):
        """Test the text that each helper writes in a document"""
        for expression, expected in EXAMPLES.items():
            with self.subTest(expression=expression):
                self.assertEqual(render("{{ %s }}" % expression), str(expected))

    def test_helper_sets_have_a_fixed_text(self):
        self.assertEqual(
            render("{{ lib }}, {{ lib.datetime }}, {{ utils }}, {{ [lib] }}"),
            "lib helpers, lib.datetime helpers, utils helpers, [lib helpers]",
        )

    def test_json_helpers_write_other_objects_as_text(self):
        """Test that an object is one text in the JSON, not a list of its attributes"""
        for expression, expected in {
            "lib.to_json(lib)": '"lib helpers"',
            "lib.to_json(cycler(1, 2))": '"Cycler"',
            "lib.to_dict({'a': cycler(1, 2)})": {"a": "Cycler"},
            "lib.to_dict_safe({'a': lib})": {"a": "lib helpers"},
        }.items():
            with self.subTest(expression=expression):
                self.assertEqual(render("{{ %s }}" % expression), str(expected))

    def test_json_helpers_write_plain_values_like_the_library(self):
        for name in ["to_json", "to_dict", "to_dict_safe"]:
            for value in PLAIN_VALUES:
                with self.subTest(helper=name, value=value):
                    helper = render_values([f"lib.{name}"])[f"lib.{name}"]

                    self.assertEqual(helper(value), getattr(lib, name)(value))

    def test_create_barcode_uses_the_drawing_options(self):
        """Test that drawing options apply and other writer attributes do not"""
        plain = utils.create_barcode("123")

        self.assertNotEqual(
            utils.create_barcode("123", options={"module_height": 10.0}), plain
        )
        self.assertEqual(
            utils.create_barcode(
                "123", options={"_text": "A", "font_path": "missing.ttf"}
            ),
            plain,
        )

    def test_unknown_helper_is_a_readable_error(self):
        """Test that a page names the helper it asks for"""
        for expression, name in UNKNOWN_HELPERS.items():
            with self.subTest(expression=expression):
                with self.assertRaises(generator.TemplateRenderingError) as error:
                    render("<p>Text</p>{{ %s }}" % expression)

                self.assertIn(f"has no helper '{name}'", error.exception.message)

    def test_template_can_check_for_a_helper(self):
        self.assertEqual(
            render(
                "{{ lib.text is defined }}|{{ lib.unknown is defined }}"
                "|{{ lib.unknown | default('other') }}"
            ),
            "True|False|other",
        )

    def test_unknown_helper_in_a_prefetch_value_is_logged(self):
        """Test that the document renders without the value and the log names the helper"""
        messages = []
        sink = logger.add(messages.append, level="WARNING", format="{message}")
        self.addCleanup(logger.remove, sink)

        html = render(
            "<p>[{{ prefetch.due }}][{{ prefetch.title }}]</p>",
            options={"prefetch": {"due": "{{ lib.unknown(1) }}", "title": "Test"}},
        )

        self.assertEqual(html, "<p>[][Test]</p>")
        self.assertEqual(len(messages), 1)
        self.assertIn("due", messages[0])
        self.assertIn("'unknown'", messages[0])


# Test Data and Fixtures
SHIPMENT_DATA = dict(
    recipient={
        "person_name": "Test Customer",
        "address_line1": "123 Test Street",
        "city": "Test City",
        "country_code": "US",
        "postal_code": "12345",
    },
    shipper={
        "company_name": "Shipper Inc",
        "address_line1": "456 Business Ave",
        "city": "Ship City",
        "country_code": "CA",
        "postal_code": "E1C4Z8",
    },
    parcels=[{"id": "pcl_1", "weight": 2.5, "weight_unit": "KG"}],
    metadata={"sales_order": "SO-1"},
    test_mode=True,
    status="shipped",
    tracking_number="TRACK123456",
)

ORDER_DATA = dict(
    order_id="ORD-1",
    order_date=datetime.date(2024, 1, 15),
    source="test",
    status="unfulfilled",
    shipping_to=SHIPMENT_DATA["recipient"],
    line_items=[
        {
            "id": "cdt_1",
            "title": "Test item",
            "sku": "SKU-1",
            "quantity": 2,
            "weight": 1.5,
            "weight_unit": "KG",
        }
    ],
    test_mode=True,
)

Colour = enum.Enum("Colour", {"red": "RED"})

# Values that the JSON helpers write in the same way as karrio.lib.
PLAIN_VALUES = [
    {"b": 1, "a": [1, None, "", 2.5, True], "c": {"d": "x, }"}},
    [{"a": None}, "b", (1, 2)],
    {"colour": Colour.red, "missing": jinja2.Undefined()},
    jinja2.Undefined(),
    '{"a": 1, "b": null}',
    None,
    5,
]

# One example per helper: the expression in a template and the text it writes.
EXAMPLES = {
    "lib.join('a', None, 'b')": ["a", "b"],
    "lib.text('a', None, 'b')": "a b",
    "lib.to_slug('My Service')": "my_service",
    "lib.to_snake_case('MyService')": "my_service",
    "lib.identity('a')": "a",
    "lib.to_int('15.2')": 16,
    "lib.to_decimal('14.899')": 14.9,
    "lib.to_numeric_decimal(1.0, 7, 3)": "0001000",
    "lib.to_money('25.999')": 26.0,
    "lib.format_decimal(14.899, 1)": 14.9,
    "lib.to_list('a')": ["a"],
    "lib.fdate('2024-01-15')": "2024-01-15",
    "lib.ftime('14:30:00')": "14:30",
    "lib.flocaltime('14:30:00')": "14:30 PM",
    "lib.fdatetime('2024-01-15 14:30:00', output_format='%d/%m/%Y')": "15/01/2024",
    "lib.ftimestamp('1705334400')": "16:00",
    "lib.fiso_timestamp('2024-01-15', '14:30')": "2024-01-15T14:30:00.000Z",
    "lib.to_date('2024-01-15')": "2024-01-15 00:00:00",
    "lib.to_next_business_datetime('2024-01-13 12:00:00')": "2024-01-15 10:00:00",
    "lib.datetime.date(2024, 1, 15)": "2024-01-15",
    "lib.datetime.datetime(2024, 1, 15)": "2024-01-15 00:00:00",
    "lib.datetime.time(14, 30)": "14:30:00",
    "lib.datetime.timedelta(days=30)": "30 days, 0:00:00",
    "lib.datetime.timezone.utc": "UTC",
    "lib.to_json({'a': 1})": '{\n    "a": 1\n}',
    "lib.to_dict('{\"a\": 1}')": {"a": 1},
    "lib.to_dict_safe('{\"a\": 1}')": {"a": 1},
    "lib.to_query_string({'a': 'b c'})": "a=b+c",
    "lib.to_query_unquote('b%20c')": "b c",
    "lib.encode_base64('a'.encode())": "YQ==\n",
    "lib.binary_to_base64('YQ==')": "YQ==",
    "lib.decode('a'.encode())": "a",
    "lib.to_zip4('12345')": None,
    "lib.to_zip5('12345-6789')": "12345",
    "lib.to_country_name('CA')": "Canada",
    "lib.to_state_name('CA', 'US')": "California",
    "utils.date_format('2024-01-15 14:30:00', output_format='%H:%M')": "14:30",
    "utils.datetime(2024, 1, 15).strftime('%d/%m/%Y')": "15/01/2024",
    "utils.datetime.strptime('2024-01-15', '%Y-%m-%d')": "2024-01-15 00:00:00",
    "utils.create_barcode('123')": utils.create_barcode("123"),
    "utils.generate_code('123')": utils.generate_code("123"),
    "units.CountryISO.CA": "124",
    "units.PAGE_SEPARATOR": generator.PAGE_SEPARATOR,
}

# The function names in the examples, such as "lib.text".
HELPERS = sorted({_.split("(")[0] for _ in EXAMPLES if "(" in _})

UNKNOWN_HELPERS = {
    "lib.unknown": "unknown",
    "lib.unknown()": "unknown",
    "lib['unknown']": "unknown",
    "lib.unknown.other": "unknown",
    "lib.utils": "utils",
    "lib.units.CountryISO": "units",
    "lib.base64": "base64",
    "lib.functools": "functools",
    "lib.failsafe": "failsafe",
    "lib.request": "request",
    "lib.load_json": "load_json",
    "lib.to_object": "to_object",
    "lib.to_buffer": "to_buffer",
    "lib.bundle_pdfs": "bundle_pdfs",
    "lib.run_concurently": "run_concurently",
    "utils.unknown": "unknown",
    "utils.lib": "lib",
    "utils.io": "io",
    "utils.PIL": "PIL",
}
