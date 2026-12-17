import logging

logging.disable(logging.CRITICAL)

from karrio.server.events.tests.test_tracking_tasks import *
from karrio.server.events.tests.test_webhooks import *
from karrio.server.events.tests.test_batch_webhooks import *
from karrio.server.events.tests.test_events import *
from karrio.server.events.tests.test_shipment_events import *
from karrio.server.events.tests.test_tracing_retention import *
from karrio.server.events.tests.test_task_locks import *
