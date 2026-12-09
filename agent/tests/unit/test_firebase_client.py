"""Tests for firebase_client.py — high-level Firebase client (presence, metrics, commands)."""

import pytest
import requests
from unittest.mock import MagicMock, patch, PropertyMock
import logging
import threading
import time
import sys

# Pre-mock Windows-specific and heavy deps before importing firebase_client
_MOCK_MODULES = {
    "win32api": MagicMock(),
    "win32con": MagicMock(),
    "win32event": MagicMock(),
    "win32service": MagicMock(),
    "win32serviceutil": MagicMock(),
    "servicemanager": MagicMock(),
    "win32ts": MagicMock(),
    "win32process": MagicMock(),
    "win32gui": MagicMock(),
    "win32security": MagicMock(),
    "pywintypes": MagicMock(),
    "wmi": MagicMock(),
}

# Only patch modules that aren't already importable
_patches = {}
for mod_name, mock_obj in _MOCK_MODULES.items():
    if mod_name not in sys.modules:
        _patches[mod_name] = mock_obj

try:
    _before = set(sys.modules)
    with patch.dict("sys.modules", _patches):
        from firebase_client import FirebaseClient, DISPLAY_ALERT_EVENT_TYPES
        from command_router import COMMAND_DEFERRED
        from connection_manager import ConnectionManager, ConnectionState
        from firestore_rest_client import FirestoreRestClient
        from auth_manager import AuthManager
        # patch.dict restores sys.modules wholesale on exit, evicting every
        # module these imports added while the classes above stay bound to it.
        # A later patch("firebase_client.<name>") would then import a SECOND
        # firebase_client and stub that one, leaving the constructor reading the
        # real shared_utils — which reads and seeds the machine identity. Keep
        # what the imports produced; in a full-suite run they were already there.
        _imported = {name: module for name, module in sys.modules.items()
                     if name not in _before and name not in _patches}
    sys.modules.update(_imported)
except ImportError as exc:
    pytest.skip(f"firebase_client not importable: {exc}", allow_module_level=True)
except Exception as exc:
    pytest.skip(f"firebase_client import failed: {exc}", allow_module_level=True)


@pytest.fixture
def logger():
    return logging.getLogger("test_firebase_client")


@pytest.fixture
def mock_auth_manager():
    """Mock AuthManager that claims to be authenticated."""
    am = MagicMock(spec=AuthManager)
    am.get_valid_token.return_value = "fake-token"
    am.is_authenticated.return_value = True
    am._site_id = "test-site"
    am.machine_id = "TEST-MACHINE"
    am.api_base = "https://owlette.app/api"
    return am


@pytest.fixture
def mock_rest_client():
    """Pre-built mock FirestoreRestClient."""
    rc = MagicMock(spec=FirestoreRestClient)
    rc.get_document.return_value = None
    rc.set_document.return_value = None
    rc.update_document.return_value = None
    rc.delete_document.return_value = None
    rc.collection.return_value = MagicMock()
    return rc


@pytest.fixture
def firebase_client(mock_auth_manager, mock_rest_client):
    """Create a FirebaseClient with all dependencies mocked out."""
    with patch("firebase_client.FirestoreRestClient", return_value=mock_rest_client), \
         patch("firebase_client.shared_utils") as mock_su:
        # shared_utils stubs
        mock_su.get_data_path.return_value = "/tmp/owlette"
        mock_su.get_system_metrics.return_value = {"cpu": 10, "memory": 50}
        mock_su.APP_VERSION = "2.2.1"
        # machine_id is read straight off shared_utils in __init__; without a
        # stub it becomes a MagicMock and every id-shaped assertion depends on
        # whether this module was still in sys.modules when patch() resolved it.
        mock_su.get_machine_id.return_value = "TEST-MACHINE"

        try:
            client = FirebaseClient(
                auth_manager=mock_auth_manager,
                project_id="test-project",
                site_id="test-site",
            )
        except Exception:
            pytest.skip("FirebaseClient construction failed with mocks")
            return

        # Constructor may or may not have set db.
        client.db = mock_rest_client
        return client


# TestInit — construction with mocked dependencies
class TestInit:
    def test_can_construct(self, firebase_client):
        """FirebaseClient should be constructable with mocked deps."""
        assert firebase_client is not None

    def test_has_connection_manager(self, firebase_client):
        assert firebase_client.connection_manager is not None
        assert isinstance(firebase_client.connection_manager, ConnectionManager)

    def test_site_id_stored(self, firebase_client):
        assert firebase_client.site_id == "test-site"

    def test_machine_id_is_set(self, firebase_client):
        """The persisted identity, taken from the stub rather than from the
        machine — an id that is really the hostname means the fixture's
        shared_utils stub landed on a different module object than the
        constructor reads, and the constructor seeded a real identity file."""
        assert firebase_client.machine_id == "TEST-MACHINE"


# TestPresence — heartbeat writes to the correct Firestore path
class TestPresence:
    def test_update_presence_calls_firestore(self, firebase_client, mock_rest_client):
        """_update_presence should write to Firestore via collection/document chain."""
        firebase_client.running = True
        firebase_client.connection_manager._state = ConnectionState.CONNECTED

        mock_doc_ref = MagicMock()
        mock_machine_coll = MagicMock()
        mock_machine_coll.document.return_value = mock_doc_ref
        mock_site_doc = MagicMock()
        mock_site_doc.collection.return_value = mock_machine_coll
        mock_sites_coll = MagicMock()
        mock_sites_coll.document.return_value = mock_site_doc
        mock_rest_client.collection.return_value = mock_sites_coll

        firebase_client._update_presence(True)

        mock_rest_client.collection.assert_called_with("sites")
        mock_sites_coll.document.assert_called_with("test-site")
        mock_site_doc.collection.assert_called_with("machines")
        mock_doc_ref.set.assert_called_once()
        call_data = mock_doc_ref.set.call_args[0][0]
        assert call_data["online"] is True


# TestMetrics — _upload_metrics writes the correct data structure
class TestMetrics:
    def test_upload_metrics_calls_firestore(self, firebase_client, mock_rest_client):
        """_upload_metrics should update the machine document with metrics."""
        firebase_client.running = True
        firebase_client.connection_manager._state = ConnectionState.CONNECTED

        mock_doc_ref = MagicMock()
        mock_machine_coll = MagicMock()
        mock_machine_coll.document.return_value = mock_doc_ref
        mock_site_doc = MagicMock()
        mock_site_doc.collection.return_value = mock_machine_coll
        mock_sites_coll = MagicMock()
        mock_sites_coll.document.return_value = mock_site_doc
        mock_rest_client.collection.return_value = mock_sites_coll

        metrics_data = {
            "cpu_percent": 45.2,
            "memory_percent": 67.8,
            "processes": {"proc1": {"status": "running"}},
        }

        # a landed heartbeat starts the start-up inventory sync: not under test
        with patch.object(firebase_client, '_sync_software_inventory'):
            firebase_client._upload_metrics(metrics_data)
            _join_inventory_syncs()

        assert mock_doc_ref.update.called


# TestErrorHandling — connection errors handled gracefully
class TestErrorHandling:
    def test_presence_skipped_when_disconnected(self, firebase_client, mock_rest_client):
        """When disconnected, _update_presence should skip without error."""
        firebase_client.connection_manager._state = ConnectionState.DISCONNECTED

        firebase_client._update_presence(True)
        mock_rest_client.collection.assert_not_called()

    def test_presence_skipped_when_db_is_none(self, firebase_client):
        """When db is None, _update_presence should skip."""
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        firebase_client.db = None

        firebase_client._update_presence(True)


# TestSiteMetadataFromApi — GET /api/agent/site, the path that actually resolves
class TestSiteMetadataFromApi:
    """Site display name AND schedule timezone come from `GET /api/agent/site` —
    rules scope the agent to its own machine subtree, so it cannot read
    `sites/{siteId}`.

    Three load-bearing invariants: the API answer short-circuits the Firestore
    read; the timezone is mirrored exactly as sent, including `null` (the server
    owns the `schedulesFollowSiteTime` policy, the agent never re-derives it); and
    an API failure must not latch — the endpoint may just not be deployed yet, so
    the next connect and the 900s refresh both retry.
    """

    @staticmethod
    def _response(status=200, payload=None):
        resp = MagicMock()
        resp.status_code = status
        resp.json.return_value = payload if payload is not None else {}
        return resp

    def test_caches_the_name_from_the_endpoint_and_skips_firestore(
        self, firebase_client, mock_rest_client
    ):
        mock_rest_client.get_document.reset_mock()
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(200, {'name': 'TEC'})) as get:
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'
        get.assert_called_once()
        assert get.call_args[0][0] == 'https://dev.owlette.app/api/agent/site'
        assert get.call_args[1]['headers'] == {'Authorization': 'Bearer fake-token'}
        # The site rides on the token, so nothing is sent with the request.
        assert 'params' not in get.call_args[1]
        # An API answer is the whole answer — no site-document read.
        mock_rest_client.get_document.assert_not_called()

    def test_takes_the_timezone_the_endpoint_offers(self, firebase_client):
        # The inversion of the deferral guard this replaces (which asserted
        # `site_timezone is None` against this exact response). The route only
        # sends a timezone for a site whose `schedulesFollowSiteTime` is true, so
        # caching it here IS the opt-in landing on the machine.
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get',
                   return_value=self._response(200, {'name': 'TEC', 'timezone': 'America/Los_Angeles'})):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'
        assert firebase_client.site_timezone == 'America/Los_Angeles'

    def test_a_null_timezone_clears_a_cached_one(self, firebase_client):
        # Opting back out has to reach the fleet. Guarding the assignment with
        # `if timezone:` would leave every machine evaluating its windows against
        # the timezone the site just abandoned, until the next service restart.
        firebase_client.site_timezone = 'America/Los_Angeles'

        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get',
                   return_value=self._response(200, {'name': 'TEC', 'timezone': None})):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_timezone is None

    def test_a_site_that_never_opted_in_stays_on_machine_local_time(self, firebase_client):
        # The overwhelmingly common shape: absent flag ⇒ the route omits the key
        # entirely ⇒ machine-local, exactly as every pre-3.3.0 agent behaved.
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(200, {'name': 'TEC'})):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_timezone is None

    def test_a_padded_timezone_is_trimmed_and_a_blank_one_is_not_a_timezone(
        self, firebase_client
    ):
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get',
                   return_value=self._response(200, {'name': 'TEC', 'timezone': '  Asia/Tokyo  '})):
            firebase_client._fetch_site_metadata()
        assert firebase_client.site_timezone == 'Asia/Tokyo'

        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get',
                   return_value=self._response(200, {'name': 'TEC', 'timezone': '   '})):
            firebase_client._fetch_site_metadata()
        # Whitespace is not a zone — and it must clear, not linger.
        assert firebase_client.site_timezone is None

    def test_only_the_transitions_are_logged(self, firebase_client):
        # The 900s refresh re-answers the same question 96 times a day. Logging
        # every answer would bury the one line that matters — the change.
        payload = self._response(200, {'name': 'TEC', 'timezone': 'Asia/Tokyo'})
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=payload), \
             patch.object(firebase_client, 'logger') as logger:
            firebase_client._fetch_site_metadata()
            first_pass = logger.info.call_count
            firebase_client._fetch_site_metadata()
            firebase_client._fetch_site_metadata()

            assert logger.info.call_count == first_pass

            # …but a real change still speaks up.
            payload.json.return_value = {'name': 'TEC', 'timezone': None}
            firebase_client._fetch_site_metadata()
            assert logger.info.call_count > first_pass

    def test_an_unnamed_site_answers_null_and_still_settles_the_question(
        self, firebase_client, mock_rest_client
    ):
        mock_rest_client.get_document.reset_mock()
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(200, {'name': None})):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name is None
        mock_rest_client.get_document.assert_not_called()

    def test_a_non_200_falls_through_to_the_firestore_read(
        self, firebase_client, mock_rest_client
    ):
        mock_rest_client.get_document.reset_mock()
        mock_rest_client.get_document.return_value = {'name': 'TEC', 'timezone': 'UTC'}
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(404)):
            firebase_client._fetch_site_metadata()

        mock_rest_client.get_document.assert_called_once_with('sites/test-site')
        assert firebase_client.site_name == 'TEC'

    def test_a_network_failure_falls_through_without_raising(
        self, firebase_client, mock_rest_client
    ):
        mock_rest_client.get_document.reset_mock()
        mock_rest_client.get_document.return_value = None
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', side_effect=OSError('connection reset by peer')):
            firebase_client._fetch_site_metadata()

        mock_rest_client.get_document.assert_called_once()
        assert firebase_client.site_name is None

    def test_the_failure_is_warned_once_but_retried_every_time(
        self, firebase_client, mock_rest_client
    ):
        # An undeployed endpoint is a server fact, not a permanent agent one —
        # retry every connect, log once.
        mock_rest_client.get_document.return_value = None
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(404)) as get, \
             patch.object(firebase_client, 'logger') as logger:
            firebase_client._fetch_site_metadata()
            firebase_client._fetch_site_metadata()
            firebase_client._fetch_site_metadata()

        assert get.call_count == 3
        assert logger.warning.call_count == 1

    def test_recovers_on_a_later_connect_once_the_route_is_deployed(
        self, firebase_client, mock_rest_client
    ):
        mock_rest_client.get_document.return_value = None
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get',
                   side_effect=[self._response(404), self._response(200, {'name': 'TEC'})]):
            firebase_client._fetch_site_metadata()
            assert firebase_client.site_name is None
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'

    def test_a_padded_name_is_trimmed(self, firebase_client):
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(200, {'name': '  TEC  '})):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'

    # keep screens awake — on by default (owner, 2026-10-03)

    def test_keep_awake_is_on_before_the_first_answer(self, firebase_client):
        assert firebase_client.site_keep_awake is True

    def test_mirrors_the_keep_awake_switch_both_ways(self, firebase_client):
        payload = self._response(200, {'name': 'TEC', 'keepAwake': False})
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=payload):
            firebase_client._fetch_site_metadata()
            assert firebase_client.site_keep_awake is False

            payload.json.return_value = {'name': 'TEC', 'keepAwake': True}
            firebase_client._fetch_site_metadata()
            assert firebase_client.site_keep_awake is True

    def test_an_answer_without_keep_awake_reads_as_on(self, firebase_client):
        # A server that predates the field answers without it; only an explicit
        # false turns the switch off.
        firebase_client.site_keep_awake = False
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(200, {'name': 'TEC'})):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_keep_awake is True

    @pytest.mark.parametrize('failure', [
        {'return_value': MagicMock(status_code=500)},
        {'side_effect': OSError('connection reset by peer')},
    ])
    def test_a_failed_fetch_keeps_the_last_keep_awake_value(
        self, firebase_client, mock_rest_client, failure
    ):
        # Falling back to the default here would switch a site that turned it off
        # back on for every blip. The Firestore fallback answering does not count
        # either: keepAwake does not live on the site document.
        firebase_client.site_keep_awake = False
        mock_rest_client.get_document.return_value = {'name': 'TEC'}
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', **failure):
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_keep_awake is False

    def test_only_keep_awake_transitions_are_logged(self, firebase_client):
        payload = self._response(200, {'name': 'TEC', 'keepAwake': False})
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=payload), \
             patch.object(firebase_client, 'logger') as logger:
            firebase_client._fetch_site_metadata()
            firebase_client._fetch_site_metadata()

        keep_awake_lines = [c for c in logger.info.call_args_list if 'Keep screens awake' in c[0][0]]
        assert len(keep_awake_lines) == 1

    # site move — the projection is the backstop for a site_move command an
    # offline machine never saw

    def _fetch_with(self, firebase_client, payload):
        with patch('firebase_client.shared_utils.get_api_base_url',
                   return_value='https://dev.owlette.app/api'), \
             patch('requests.get', return_value=self._response(200, payload)):
            firebase_client._fetch_site_metadata()

    def test_a_projected_move_reaches_the_move_callback(self, firebase_client, mock_rest_client):
        mock_rest_client.get_document.reset_mock()
        heard = MagicMock()
        firebase_client.register_move_callback(heard)

        self._fetch_with(firebase_client, {'name': 'TEC', 'move': {'moveId': 'site-a:TEST-MACHINE'}})

        heard.assert_called_once_with('site-a:TEST-MACHINE')
        assert firebase_client.site_name == 'TEC'
        mock_rest_client.get_document.assert_not_called()

    @pytest.mark.parametrize('payload', [
        {'name': 'TEC'},
        {'name': 'TEC', 'move': None},
        {'name': 'TEC', 'move': {}},
        {'name': 'TEC', 'move': 'site-a:TEST-MACHINE'},
    ])
    def test_no_projected_move_no_callback(self, firebase_client, payload):
        heard = MagicMock()
        firebase_client.register_move_callback(heard)

        self._fetch_with(firebase_client, payload)

        heard.assert_not_called()
        assert firebase_client.site_name == 'TEC'

    def test_a_move_with_no_callback_registered_still_settles_the_metadata(
        self, firebase_client, mock_rest_client
    ):
        mock_rest_client.get_document.reset_mock()

        self._fetch_with(firebase_client, {'name': 'TEC', 'move': {'moveId': 'site-a:TEST-MACHINE'}})

        assert firebase_client.site_name == 'TEC'
        mock_rest_client.get_document.assert_not_called()

    def test_a_failing_move_callback_costs_the_metadata_nothing(
        self, firebase_client, mock_rest_client, caplog
    ):
        mock_rest_client.get_document.reset_mock()
        firebase_client.register_move_callback(MagicMock(side_effect=RuntimeError('boom')))

        with caplog.at_level(logging.ERROR):
            self._fetch_with(firebase_client, {
                'name': 'TEC', 'timezone': 'Asia/Tokyo',
                'move': {'moveId': 'site-a:TEST-MACHINE'},
            })

        assert firebase_client.site_name == 'TEC'
        assert firebase_client.site_timezone == 'Asia/Tokyo'
        # the api answered: a callback failure is no reason to fall back
        mock_rest_client.get_document.assert_not_called()
        assert 'boom' in caplog.text


# TestSiteMetadata — the sites/{siteId} read kept for a future rule grant
class TestSiteMetadata:
    """`_fetch_site_metadata` caches the site timezone (schedule evaluation) and
    display name. Both optional — consumers fall back to machine-local time and
    the site id — so an unreadable site document must not raise.

    Covers the Firestore fallback: the API lookup declines throughout (see
    `TestSiteMetadataFromApi` for the path it declines from).

    This path reads the raw site document, so unlike the API path it has to apply
    the `schedulesFollowSiteTime` opt-in itself. It must never be the loophole
    that turns site-time scheduling on for a site that declined it.
    """

    @pytest.fixture(autouse=True)
    def _api_declines(self, firebase_client):
        with patch.object(firebase_client, '_fetch_site_metadata_from_api', return_value=False):
            yield

    def test_a_site_that_has_not_opted_in_keeps_machine_local_time(
        self, firebase_client, mock_rest_client
    ):
        # A timezone on the site document is not consent: it has been set on
        # nearly every site for years, purely for dashboard display.
        mock_rest_client.get_document.reset_mock()
        mock_rest_client.get_document.return_value = {
            'name': 'TEC',
            'timezone': 'America/Los_Angeles',
        }

        firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'
        assert firebase_client.site_timezone is None
        # One round trip, on the site document itself.
        mock_rest_client.get_document.assert_called_once_with('sites/test-site')

    def test_the_flagged_twin_caches_the_timezone(self, firebase_client, mock_rest_client):
        mock_rest_client.get_document.reset_mock()
        mock_rest_client.get_document.return_value = {
            'name': 'TEC',
            'timezone': 'America/Los_Angeles',
            'schedulesFollowSiteTime': True,
        }

        firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'
        assert firebase_client.site_timezone == 'America/Los_Angeles'

    def test_a_declining_site_clears_a_cached_timezone(self, firebase_client, mock_rest_client):
        firebase_client.site_timezone = 'America/Los_Angeles'
        mock_rest_client.get_document.return_value = {
            'name': 'TEC',
            'timezone': 'America/Los_Angeles',
            'schedulesFollowSiteTime': False,
        }

        firebase_client._fetch_site_metadata()

        assert firebase_client.site_timezone is None

    @pytest.mark.parametrize('flag', ['true', 1, 'yes', {}, []])
    def test_only_a_real_true_opts_a_site_in(self, firebase_client, mock_rest_client, flag):
        # `is True`, not truthiness: a string "true" out of a hand-edited document
        # or a loose REST decode must not move a fleet onto a different clock.
        mock_rest_client.get_document.return_value = {
            'name': 'TEC',
            'timezone': 'America/Los_Angeles',
            'schedulesFollowSiteTime': flag,
        }

        firebase_client._fetch_site_metadata()

        assert firebase_client.site_timezone is None

    def test_an_unnamed_site_leaves_the_name_unset(self, firebase_client, mock_rest_client):
        # Pre-name-column or whitespace-only sites must yield None (not ''), so
        # the consumer falls back to the site id.
        mock_rest_client.get_document.return_value = {
            'timezone': 'UTC', 'name': '', 'schedulesFollowSiteTime': True,
        }

        firebase_client._fetch_site_metadata()

        assert firebase_client.site_name is None
        assert firebase_client.site_timezone == 'UTC'

    def test_a_missing_site_document_changes_nothing(self, firebase_client, mock_rest_client):
        firebase_client.site_name = 'TEC'
        mock_rest_client.get_document.return_value = None

        firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'

    def test_a_denial_is_said_once_and_then_stops_being_asked(
        self, firebase_client, mock_rest_client
    ):
        # Live failure mode: the agent's token has no site-level read, so this
        # 403s forever. One warning, one attempt, never raise — raising would take
        # the connect path down.
        mock_rest_client.get_document.reset_mock()
        mock_rest_client.get_document.side_effect = RuntimeError(
            '403 Client Error: Forbidden for url: https://firestore.googleapis.com/…')

        with patch.object(firebase_client, 'logger') as logger:
            firebase_client._fetch_site_metadata()
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name is None
        assert firebase_client.site_timezone is None
        assert logger.warning.call_count == 1
        assert mock_rest_client.get_document.call_count == 1

    def test_a_transient_failure_is_quiet_and_tried_again(
        self, firebase_client, mock_rest_client
    ):
        # A dropped socket says nothing about permission — next connect retries,
        # silently.
        mock_rest_client.get_document.reset_mock()
        mock_rest_client.get_document.side_effect = [
            OSError('connection reset by peer'),
            {'name': 'TEC'},
        ]

        with patch.object(firebase_client, 'logger') as logger:
            firebase_client._fetch_site_metadata()
            assert firebase_client.site_name is None
            firebase_client._fetch_site_metadata()

        assert firebase_client.site_name == 'TEC'
        assert logger.warning.call_count == 0
        assert logger.debug.call_count == 1

    def test_skips_the_read_when_there_is_no_client(self, firebase_client, mock_rest_client):
        firebase_client.db = None
        mock_rest_client.get_document.reset_mock()

        firebase_client._fetch_site_metadata()

        mock_rest_client.get_document.assert_not_called()


# TestSiteMetadataRefresh — the 900s re-read that keeps the cache honest
class TestSiteMetadataRefresh:
    """Site metadata used to be read once per connect, so a site opting into
    site-time schedules (or renaming itself) reached a machine only on its next
    reconnect — for a healthy agent, potentially days.

    It is paced on the METRICS thread, deliberately: `_fetch_site_metadata` is an
    HTTP round trip with a 10s timeout, and the 5s main service loop must never
    block on the network. These are structural assertions because `_metrics_loop`
    is an unbounded `while self.running` loop that uploads telemetry — the repo
    guards such loops the same way elsewhere.
    """

    @staticmethod
    def _loop_src():
        import inspect
        return inspect.getsource(FirebaseClient._metrics_loop)

    def test_the_metrics_loop_refreshes_the_metadata(self):
        assert 'self._fetch_site_metadata()' in self._loop_src()

    def test_it_is_paced_at_900s_like_the_cleanup_beside_it(self):
        src = self._loop_src()
        assert 'last_site_metadata_refresh' in src
        assert 'now - last_site_metadata_refresh > 900' in src

    def test_a_failed_refresh_cannot_take_the_heartbeat_thread_down(self):
        # This loop IS the heartbeat: an escaping exception marks the machine
        # offline fleet-wide. The refresh is best-effort, like the cleanup.
        src = self._loop_src()
        after = src.split('self._fetch_site_metadata()', 1)[1]
        assert 'except Exception' in after.split('\n\n', 1)[0]

    def test_it_only_runs_while_connected(self):
        src = self._loop_src()
        # Same `if self.connected:` arm as the metrics upload and the cleanup —
        # there is nothing to ask while the transport is down.
        assert src.index('if self.connected:') < src.index('self._fetch_site_metadata()')


# TestEnsureDisplayModesCatalogue — A3.2 cache-by-signature guard
@pytest.mark.windows(reason='patches display_manager, which is windows-only')
class TestEnsureDisplayModesCatalogue:
    """`_ensure_display_modes_catalogue` uploads once per signatureHash. The
    dashboard dispatches `enumerate_display_modes` every time the editor opens,
    so the cache-by-hash guard keeps a stable topology cheap.
    """

    def _canned_result(self, signature_hash: str = 'hash-abc-123'):
        return {
            'ok': True,
            'schemaVersion': 1,
            'signatureHash': signature_hash,
            'capturedAt': 1_700_000_000,
            'byEdidHash': {
                'edid-1': {
                    'modes': [
                        {'w': 3840, 'h': 2160, 'hz': 60},
                        {'w': 1920, 'h': 1080, 'hz': 60},
                    ],
                    'dpiScales': [100, 125, 150, 175, 200],
                },
            },
            'enumerationFailed': False,
        }

    def _patch_enumerate(self, monkeypatch, result):
        import display_manager
        monkeypatch.setattr(
            display_manager,
            'enumerate_modes_via_user_session',
            lambda: result,
        )

    def test_uploads_on_first_call(self, firebase_client, mock_rest_client, monkeypatch):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        self._patch_enumerate(monkeypatch, self._canned_result())
        result = firebase_client._ensure_display_modes_catalogue()
        assert result['ok'] is True
        assert result['uploaded'] is True
        assert result['monitorCount'] == 1
        assert result['modeCount'] == 2
        assert firebase_client._cached_display_modes_hash == 'hash-abc-123'

    def test_second_call_with_unchanged_hardware_is_noop(
        self, firebase_client, mock_rest_client, monkeypatch,
    ):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        self._patch_enumerate(monkeypatch, self._canned_result())
        firebase_client._ensure_display_modes_catalogue()
        # Reset so the second call can assert `set()` was NOT called.
        mock_rest_client.reset_mock()
        second = firebase_client._ensure_display_modes_catalogue()
        assert second['ok'] is True
        assert second['uploaded'] is False
        assert second['reason'] == 'unchanged'
        # No Firestore writes for the redundant dispatch.
        mock_rest_client.collection.assert_not_called()

    def test_force_bypasses_cache(self, firebase_client, mock_rest_client, monkeypatch):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        self._patch_enumerate(monkeypatch, self._canned_result())
        firebase_client._ensure_display_modes_catalogue()
        mock_rest_client.reset_mock()
        forced = firebase_client._ensure_display_modes_catalogue(force=True)
        assert forced['uploaded'] is True
        # set() ran on the second call despite an unchanged hash.
        mock_rest_client.collection.assert_called()

    def test_changed_hash_uploads_again(
        self, firebase_client, mock_rest_client, monkeypatch,
    ):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        self._patch_enumerate(monkeypatch, self._canned_result('hash-A'))
        firebase_client._ensure_display_modes_catalogue()
        mock_rest_client.reset_mock()
        self._patch_enumerate(monkeypatch, self._canned_result('hash-B'))
        second = firebase_client._ensure_display_modes_catalogue()
        assert second['uploaded'] is True
        assert firebase_client._cached_display_modes_hash == 'hash-B'
        mock_rest_client.collection.assert_called()

    def test_enumeration_failed_skips_upload(
        self, firebase_client, mock_rest_client, monkeypatch,
    ):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        result = self._canned_result()
        result['enumerationFailed'] = True
        result['byEdidHash'] = {}
        self._patch_enumerate(monkeypatch, result)
        out = firebase_client._ensure_display_modes_catalogue()
        assert out['ok'] is True
        assert out['uploaded'] is False
        assert out['reason'] == 'enumeration_failed'
        mock_rest_client.collection.assert_not_called()

    def test_helper_failure_passes_through(
        self, firebase_client, mock_rest_client, monkeypatch,
    ):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        self._patch_enumerate(monkeypatch, {
            'ok': False,
            'error': 'helper spawn failed',
            'code': 'helper_failed',
        })
        out = firebase_client._ensure_display_modes_catalogue()
        assert out['ok'] is False
        assert out['code'] == 'helper_failed'
        mock_rest_client.collection.assert_not_called()

    def test_skipped_when_disconnected(
        self, firebase_client, mock_rest_client, monkeypatch,
    ):
        firebase_client.connection_manager._state = ConnectionState.DISCONNECTED
        self._patch_enumerate(monkeypatch, self._canned_result())
        out = firebase_client._ensure_display_modes_catalogue()
        assert out['ok'] is True
        assert out['uploaded'] is False
        assert out['reason'] == 'offline'
        mock_rest_client.collection.assert_not_called()


# TestTerminalCommandStatus — completed vs failed hangs on the "Error:" prefix
# in the handler result. roost handlers once returned "sync_pull failed: ..."
# with no prefix, so a refused deploy was stored as status:'completed'.
class TestTerminalCommandStatus:
    @staticmethod
    def _run(firebase_client, result, monkeypatch):
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        firebase_client.command_callback = lambda cmd_id, cmd_data: result
        monkeypatch.setattr(firebase_client, '_mark_command_running', MagicMock())
        monkeypatch.setattr(firebase_client, '_mark_command_completed', MagicMock())
        monkeypatch.setattr(firebase_client, '_mark_command_failed', MagicMock())
        monkeypatch.setattr(firebase_client, '_upload_metrics', MagicMock())
        with patch('firebase_client.shared_utils'):
            firebase_client._execute_command('cmd-1', {'type': 'sync_pull'})
        return firebase_client

    def test_error_prefixed_result_is_marked_failed(self, firebase_client, monkeypatch):
        client = self._run(
            firebase_client,
            'Error: sync_pull refused: extract_root is not allowed by '
            'destination_allowlist',
            monkeypatch,
        )
        client._mark_command_failed.assert_called_once()
        client._mark_command_completed.assert_not_called()
        assert 'destination_allowlist' in client._mark_command_failed.call_args[0][1]

    def test_success_result_is_marked_completed(self, firebase_client, monkeypatch):
        client = self._run(
            firebase_client, 'sync_pull complete (distribution 3)', monkeypatch,
        )
        client._mark_command_completed.assert_called_once()
        client._mark_command_failed.assert_not_called()

    def test_a_deferred_command_gets_no_terminal_status_here(
        self, firebase_client, monkeypatch,
    ):
        """A handler that kept working on a thread of its own owns the write.
        Marking the command here puts a terminal status in front of the
        progress that handler is still to report - and nothing rewrites a
        status once the progress has landed on top of it."""
        client = self._run(firebase_client, COMMAND_DEFERRED, monkeypatch)
        client._mark_command_completed.assert_not_called()
        client._mark_command_failed.assert_not_called()


@pytest.mark.skipif(
    sys.platform == 'win32', reason='display_manager imports fine on Windows')
class TestDisplayProfileOffWindows:
    """display_manager asserts the Windows x64 ABI while it builds its
    structures, so off Windows the lazy import raises AssertionError rather
    than ImportError. first a guard that caught only ImportError put that
    assertion through every heartbeat, then the catch-all logged it on every
    heartbeat (issue #27, #28 log tails); now a mac and a linux machine build
    the profile from display_profile, which imports everywhere, and
    display_manager is still never imported there."""

    def test_the_heartbeat_builds_the_profile_without_display_manager(
        self, firebase_client, monkeypatch, caplog,
    ):
        import display_profile

        monkeypatch.delitem(sys.modules, 'display_manager', raising=False)
        # no display to read on a ci runner: the read that failed, which is never uploaded
        failed = {'schemaVersion': 1, 'signatureHash': '', 'capturedAt': 0, 'monitors': [],
                  'mosaicActive': False, 'enumerationFailed': True}
        monkeypatch.setattr(display_profile, 'build_display_profile', lambda: failed)
        firebase_client._cached_display_profile = None
        firebase_client._last_display_check = 0.0

        with caplog.at_level(logging.WARNING):
            assert firebase_client._ensure_display_profile() == failed

        assert failed['signatureHash'] == display_profile.display_signature(failed)
        assert 'display' not in caplog.text.lower()
        assert 'display_manager' not in sys.modules


class TestProfilesUploadOncePerClient:
    """A re-pair builds a new client, often onto the same site and machine id,
    and removing a machine deletes its hardware docs. A hash persisted on disk
    by the old client made the new one skip the upload for good, so the
    dashboard showed `CPU0` for an `Apple M5 Max` (Bryant Place, 2026-10-12)."""

    @staticmethod
    def _client(mock_auth_manager, data_dir):
        rest = MagicMock(spec=FirestoreRestClient)
        rest.collection.return_value = MagicMock()
        with patch("firebase_client.FirestoreRestClient", return_value=rest), \
             patch("firebase_client.shared_utils") as mock_su:
            mock_su.get_data_path.side_effect = lambda rel: str(data_dir / rel)
            mock_su.get_machine_id.return_value = "TEST-MACHINE"
            mock_su.APP_VERSION = "4.1.9"
            client = FirebaseClient(
                auth_manager=mock_auth_manager,
                project_id="test-project",
                site_id="test-site",
            )
        client.db = rest
        client.connection_manager._state = ConnectionState.CONNECTED
        return client

    def test_a_new_client_uploads_the_hardware_profile_again(
        self, mock_auth_manager, tmp_path, monkeypatch,
    ):
        import hardware_profile
        monkeypatch.setattr(hardware_profile, 'build_profile', lambda: {
            'signatureHash': 'hw-hash', 'cpus': [{'id': 'CPU0', 'model': 'Apple M5 Max'}],
        })
        for _ in range(2):
            client = self._client(mock_auth_manager, tmp_path)
            client._ensure_profile()
            client.db.collection.assert_called_once_with('sites')

    def test_the_same_client_does_not_upload_an_unchanged_profile_twice(
        self, mock_auth_manager, tmp_path, monkeypatch,
    ):
        import hardware_profile
        monkeypatch.setattr(hardware_profile, 'build_profile', lambda: {'signatureHash': 'hw-hash'})
        client = self._client(mock_auth_manager, tmp_path)
        client._ensure_profile()
        client._last_profile_check = 0.0
        client._ensure_profile()
        client.db.collection.assert_called_once_with('sites')

    @pytest.mark.windows(reason='patches display_manager, which is windows-only')
    def test_a_new_client_uploads_the_display_profile_again(
        self, mock_auth_manager, tmp_path, monkeypatch,
    ):
        import display_manager
        import nvapi_display
        monkeypatch.setattr(display_manager, 'build_display_profile', lambda: {'monitors': [{}]})
        monkeypatch.setattr(display_manager, 'display_signature', lambda profile: 'display-hash')
        monkeypatch.setattr(nvapi_display, 'detect_mosaic', lambda: None)
        monkeypatch.setattr(nvapi_display, 'detect_sync', lambda: None)
        for _ in range(2):
            client = self._client(mock_auth_manager, tmp_path)
            client._ensure_display_profile()
            client.db.collection.assert_called_once_with('sites')

    @pytest.mark.windows(reason='patches display_manager, which is windows-only')
    def test_a_new_client_uploads_the_display_modes_again(
        self, mock_auth_manager, tmp_path, monkeypatch,
    ):
        import display_manager
        monkeypatch.setattr(display_manager, 'enumerate_modes_via_user_session', lambda: {
            'ok': True, 'signatureHash': 'modes-hash', 'byEdidHash': {'edid-1': {'modes': []}},
            'enumerationFailed': False,
        })
        for _ in range(2):
            client = self._client(mock_auth_manager, tmp_path)
            assert client._ensure_display_modes_catalogue()['uploaded'] is True


# TestSendDisplayAlert — the funnels hand every audit action to
# `send_display_alert`; this gate decides which reach the API. An action with no
# `DISPLAY_EVENT_ROUTING` entry hits the endpoint's generic branch, which writes
# its own log document and duplicates what the agent already logged.
class TestSendDisplayAlert:
    def test_routed_event_is_forwarded(self, firebase_client, monkeypatch):
        send_alert = MagicMock()
        monkeypatch.setattr(firebase_client, 'send_alert', send_alert)
        firebase_client.send_display_alert('display_drift', {'changes': ['refreshHz']})
        send_alert.assert_called_once_with(
            'display_drift', {'changes': ['refreshHz']},
        )

    @pytest.mark.parametrize('event_type', [
        'display_auto_restore_fired',
        'display_apply_acked',
        'display_revert_deferred',
        'display_auto_restore_skipped_unfixable',
        'display_auto_restore_circuit_breaker_tripped',
        'display_auto_restore_parked',
        'process_crash',
    ])
    def test_unrouted_event_is_dropped(self, firebase_client, monkeypatch, event_type):
        send_alert = MagicMock()
        monkeypatch.setattr(firebase_client, 'send_alert', send_alert)
        firebase_client.send_display_alert(event_type, {'x': 1})
        send_alert.assert_not_called()

    def test_dispatch_failure_is_swallowed(self, firebase_client, monkeypatch):
        # Callers are audit paths that must never break on alert delivery.
        monkeypatch.setattr(
            firebase_client, 'send_alert',
            MagicMock(side_effect=RuntimeError('cannot start thread')),
        )
        firebase_client.send_display_alert('display_sync_lost', {})

    def test_routing_table_parity_with_web(self):
        """`DISPLAY_ALERT_EVENT_TYPES` mirrors `DISPLAY_EVENT_ROUTING`'s keys.

        Different packages, no shared import, so drift is only caught here. Not
        fatal at runtime (unlisted events degrade to log-only) but it is how the
        display alerts went dormant once. Skipped when the web tree is absent.
        """
        import re
        from pathlib import Path

        routing = (
            Path(__file__).resolve().parents[3]
            / 'web' / 'lib' / 'alerts' / 'displayEventRouting.ts'
        )
        if not routing.is_file():
            pytest.skip(f'web routing table not present at {routing}')

        source = routing.read_text(encoding='utf-8')
        body = source.split('DISPLAY_EVENT_ROUTING: Record<string, DisplayEventRoute> = {', 1)[-1]
        web_keys = set(re.findall(r'^  (display_\w+):', body, re.MULTILINE))

        assert web_keys, 'failed to parse DISPLAY_EVENT_ROUTING keys'
        assert web_keys == set(DISPLAY_ALERT_EVENT_TYPES)


# TestRemovedFromSite — the dashboard deleted this machine (#326)
class TestRemovedFromSite:
    """The config doc goes in the same batch as the machine doc, so the config
    listener seeing it vanish is one removal signal; a refused write that finds
    the machine doc gone is the other (TestRemovalSeenOnARefusedWrite). Before
    this, nothing in the agent ever noticed: it kept writing on its access
    token and each heartbeat upserted the deleted row straight back."""

    @pytest.fixture
    def connected_client(self, firebase_client, mock_rest_client):
        """A started-looking client whose config listener has registered its
        poll callback; yields (client, that callback)."""
        mock_rest_client.listen_to_document.return_value = (
            MagicMock(), threading.Event(), threading.Event())
        with patch.object(type(firebase_client.connection_manager), 'is_connected',
                          new_callable=PropertyMock, return_value=True):
            # running stays False so the listener loop returns right after
            # registering, instead of sleeping until the test is torn down.
            firebase_client._config_listener_loop()
            on_config_changed = mock_rest_client.listen_to_document.call_args.args[1]
            firebase_client.running = True
            yield firebase_client, on_config_changed

    def test_a_vanished_config_doc_ends_every_cloud_write(self, connected_client):
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)

        on_config_changed(None)

        assert client._removed is True
        assert client.connected is False, 'every writer checks connected'
        assert client.running is False, 'the metrics loop is the heartbeat'
        left.assert_called_once()
        assert 'removed from the site' in left.call_args.args[0]

    def test_the_row_is_deleted_again_after_the_site_is_left(self, connected_client, mock_rest_client):
        """A heartbeat between the dashboard's delete and the poll wrote the
        row back; hoot could still be writing until the callback ends it. So
        the delete comes after the callback, and `running` drops only once the
        callback has switched cloud sync off (the recovery reinit reads both)."""
        client, on_config_changed = connected_client
        order = []
        client.register_removed_callback(
            lambda reason: order.append(('callback', client.running, client.connected)))
        mock_rest_client.delete_document.side_effect = lambda path: order.append(('delete', path))

        on_config_changed(None)

        assert order == [
            ('callback', True, False),
            ('delete', 'sites/test-site/machines/TEST-MACHINE'),
        ]

    def test_a_delete_that_fails_does_not_undo_the_detach(self, connected_client, mock_rest_client, caplog):
        client, on_config_changed = connected_client
        client.register_removed_callback(MagicMock())
        mock_rest_client.delete_document.side_effect = RuntimeError('boom')

        with caplog.at_level(logging.WARNING):
            on_config_changed(None)

        assert client.connected is False
        assert 'could not delete the row again' in caplog.text

    def test_stop_after_a_removal_writes_no_offline_presence(self, connected_client, mock_rest_client):
        client, on_config_changed = connected_client
        client.register_removed_callback(MagicMock())
        on_config_changed(None)

        client.stop()

        # set(merge=True) on the deleted row would have recreated it as an
        # offline ghost.
        mock_rest_client.collection.assert_not_called()
        mock_rest_client.set_document.assert_not_called()

    def test_a_removal_is_reported_once(self, connected_client):
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)

        on_config_changed(None)
        on_config_changed(None)

        left.assert_called_once()

    def test_a_present_config_doc_is_not_a_removal(self, connected_client):
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)
        client.config_update_callback = MagicMock()

        with patch('firebase_client.config_sync') as cs:
            cs.configs_equal.return_value = False
            on_config_changed({'processes': []})

        left.assert_not_called()
        assert client._removed is False
        client.config_update_callback.assert_called_once_with({'processes': []})

    def test_a_removal_with_no_callback_still_stops_the_writes(self, connected_client, caplog):
        client, on_config_changed = connected_client

        with caplog.at_level(logging.WARNING):
            on_config_changed(None)

        assert client.connected is False
        assert 'No removal callback registered' in caplog.text

    @staticmethod
    def _configured_site(site_id):
        """config.json naming `site_id`, as the one key the guard reads."""
        return patch(
            'firebase_client.shared_utils.read_config',
            side_effect=lambda keys=None, **_: site_id if keys == ['firebase', 'site_id'] else None)

    def test_a_stale_client_whose_config_names_another_site_does_not_unpair(
        self, connected_client, mock_rest_client, caplog
    ):
        """A move writes the target into config.json before the source is
        cleaned. An old site's client still polling when its config doc goes
        is watching the move finish, not a removal: unpairing would wipe the
        target credentials the agent just saved."""
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)
        # the fixture's listener loop set its own event on the way out
        client._command_listener_stop = threading.Event()
        client._config_listener_stop = threading.Event()

        with self._configured_site('target-site'), caplog.at_level(logging.INFO):
            on_config_changed(None)

        left.assert_not_called()
        assert client._removed is False
        assert client.connected is True
        assert client.running is True
        assert not client._command_listener_stop.is_set()
        assert not client._config_listener_stop.is_set()
        mock_rest_client.delete_document.assert_not_called()
        lines = [r for r in caplog.records
                 if r.levelno == logging.INFO and 'target-site' in r.getMessage()]
        assert len(lines) == 1

    @pytest.mark.parametrize('configured', ['test-site', None, ''])
    def test_a_config_naming_no_other_site_is_still_a_removal(self, connected_client, configured):
        # a missing or unreadable config.json reads as None: only a config that
        # positively names another site holds a removal back
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)

        with self._configured_site(configured):
            on_config_changed(None)

        left.assert_called_once()
        assert client._removed is True

    def test_a_config_read_that_raises_is_still_a_removal(self, connected_client):
        # the poller fires once per change: a guard that raised would lose the
        # removal for good
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)

        with patch('firebase_client.shared_utils.read_config',
                   side_effect=AttributeError("'str' object has no attribute 'get'")):
            on_config_changed(None)

        left.assert_called_once()
        assert client._removed is True

    def test_two_removals_noticed_at_once_leave_the_site_once(self, connected_client):
        # the config listener and a refused heartbeat can notice it together.
        # a read of _removed answers what it read once both have read it
        client, on_config_changed = connected_client
        left = MagicMock()
        client.register_removed_callback(left)
        reached = threading.Barrier(2, timeout=1)
        state = {'removed': False}

        def read(_client):
            value = state['removed']
            try:
                reached.wait()
            except threading.BrokenBarrierError:
                pass
            return value

        def write(_client, value):
            state['removed'] = value

        client.__class__ = type('RacedClient', (FirebaseClient,), {'_removed': property(read, write)})
        both = [threading.Thread(target=client._on_removed_from_site) for _ in range(2)]
        for thread in both:
            thread.start()
        for thread in both:
            thread.join(timeout=5)

        left.assert_called_once()


def _refused():
    """What the REST client raises when the rules refuse a request."""
    response = requests.Response()
    response.status_code = 403
    return requests.exceptions.HTTPError('403 Client Error: Forbidden', response=response)


MACHINE_DOC = 'sites/test-site/machines/TEST-MACHINE'
CONFIG_DOC = 'config/test-site/machines/TEST-MACHINE'


class _EndingClock:
    """firebase_client's `time`, whose sleep ends the metrics loop after
    `passes` sleeps."""

    def __init__(self, client, passes=2):
        self.client = client
        self.passes = passes
        self.slept = 0

    def __getattr__(self, name):
        return getattr(time, name)

    def sleep(self, seconds):
        self.slept += 1
        if self.slept >= self.passes:
            self.client.running = False


class TestRemovalSeenOnARefusedWrite:
    """The token may update this machine's doc but never create it, so once a
    removal deleted the doc every heartbeat is refused. The refusal's
    reconnect restarts the config listener, and a new listener never reports
    a config doc that is already gone: the machine stayed paired until its
    token refresh was refused, up to an hour later. A refused write on the
    reconnect or the heartbeat reads the machine doc, and a doc that is gone
    is the removal."""

    @pytest.fixture
    def docs(self):
        """The documents the client reads back, by path: the machine doc is
        gone, as after a removal."""
        return {}

    @pytest.fixture
    def storage(self, mock_auth_manager):
        """A token store holding this site's credentials and no move."""
        storage = MagicMock()
        storage.get_site_and_move.return_value = ('test-site', None)
        mock_auth_manager.storage = storage
        return storage

    @pytest.fixture
    def machine_ref(self, mock_rest_client):
        """The machine doc's reference, as presence and the heartbeat reach it."""
        return (mock_rest_client.collection.return_value.document.return_value
                .collection.return_value.document.return_value)

    @pytest.fixture
    def client(self, firebase_client, mock_rest_client, machine_ref, storage, docs):
        """A started client whose writes to its machine doc are refused;
        yields (client, report_error, the removal callback)."""
        firebase_client.running = True
        firebase_client.connection_manager._state = ConnectionState.CONNECTED
        machine_ref.set.side_effect = _refused()
        machine_ref.update.side_effect = _refused()
        mock_rest_client.get_document.side_effect = lambda path, *args, **kwargs: docs.get(path)
        left = MagicMock()
        firebase_client.register_removed_callback(left)
        with patch.object(firebase_client.connection_manager, 'report_error') as report, \
             patch.object(firebase_client, '_fetch_site_metadata'), \
             patch.object(firebase_client, '_ensure_profile', return_value=None), \
             patch.object(firebase_client, '_ensure_display_profile', return_value=None), \
             patch('firebase_client.shared_utils.get_system_metrics',
                   return_value={'memory': {}, 'processes': {}}), \
             patch('session_state.update_alive'):
            yield firebase_client, report, left

    @staticmethod
    def _read_machine_doc(mock_rest_client):
        return any(call.args[0] == MACHINE_DOC for call in mock_rest_client.get_document.call_args_list)

    def test_a_refused_presence_on_reconnect_with_the_doc_gone_leaves_the_site(
        self, client, mock_rest_client,
    ):
        client, report, left = client

        client._on_connected()

        left.assert_called_once()
        assert 'removed from the site' in left.call_args.args[0]
        assert client._removed is True
        assert client.connected is False
        report.assert_not_called()
        mock_rest_client.delete_document.assert_called_once_with(MACHINE_DOC)

    def test_a_refused_heartbeat_with_the_doc_gone_leaves_the_site(self, client):
        client, report, left = client

        with patch('firebase_client.time', _EndingClock(client)):
            client._metrics_loop()

        left.assert_called_once()
        assert client._removed is True
        report.assert_not_called()

    def test_a_refused_write_from_start_only_reports(self, client, mock_rest_client):
        # start() runs on the service's own thread, at a reinit from the 5s
        # loop; its refusal reconnects, and the reconnect checks
        client, report, left = client

        client._update_presence(True)
        client._upload_metrics({'memory': {}, 'processes': {}})

        assert not self._read_machine_doc(mock_rest_client)
        left.assert_not_called()
        assert report.call_count == 2

    @pytest.mark.parametrize('error', [
        RuntimeError('firestore unavailable'),
        requests.exceptions.ConnectionError('offline'),
    ])
    def test_a_write_that_failed_for_another_reason_only_reports(
        self, client, mock_rest_client, machine_ref, error,
    ):
        client, report, left = client
        machine_ref.set.side_effect = error
        machine_ref.update.side_effect = error

        client._on_connected()

        assert not self._read_machine_doc(mock_rest_client)
        left.assert_not_called()
        report.assert_called()

    @pytest.mark.parametrize('machine_doc', [{}, {'online': True}])
    def test_a_machine_doc_that_is_there_is_not_a_removal(self, client, docs, machine_doc):
        # {} is a doc with no fields, not a missing one
        client, report, left = client
        docs[MACHINE_DOC] = machine_doc

        client._on_connected()

        left.assert_not_called()
        assert client._removed is False
        report.assert_called()

    def test_a_missing_config_doc_at_first_start_is_not_a_removal(self, client, docs):
        # a fresh pairing has its machine doc from the server, and no config
        # doc until the agent seeds it
        client, report, left = client
        docs[MACHINE_DOC] = {'machineId': 'TEST-MACHINE'}
        assert CONFIG_DOC not in docs

        client._on_connected()

        left.assert_not_called()
        assert client._removed is False

    def test_a_move_onto_this_site_awaiting_its_confirm_is_not_a_removal(
        self, client, storage, mock_rest_client,
    ):
        # the new site's machine doc appears only at the move's confirm, so
        # its writes are refused for the 15-30s before it
        client, report, left = client
        storage.get_site_and_move.return_value = ('test-site', {
            'moveId': 'site-a:TEST-MACHINE', 'phase': 'switched',
            'source': 'site-a', 'target': 'test-site',
        })

        client._on_connected()

        left.assert_not_called()
        assert not self._read_machine_doc(mock_rest_client)
        report.assert_called()

    def test_a_move_to_another_site_does_not_hold_the_removal_back(self, client, storage):
        # a move left behind by a later pairing to this site
        client, report, left = client
        storage.get_site_and_move.return_value = ('test-site', {
            'moveId': 'test-site:TEST-MACHINE', 'phase': 'switched',
            'source': 'test-site', 'target': 'site-b',
        })

        client._on_connected()

        left.assert_called_once()

    @pytest.mark.parametrize('stored_site', ['site-b', None])
    def test_a_store_naming_another_site_or_none_holds_the_removal_back(
        self, client, storage, mock_rest_client, stored_site,
    ):
        # another site: a client left on the site a move just left. none: a
        # store that could not be read, which reads as holding no move too
        client, report, left = client
        storage.get_site_and_move.return_value = (stored_site, None)

        client._on_connected()

        left.assert_not_called()
        assert not self._read_machine_doc(mock_rest_client)

    def test_a_store_read_that_fails_during_a_move_is_not_a_removal(self, client, mock_auth_manager):
        # a scanner holding the store open just after the move wrote it fails
        # a read, which reads as empty: as a second read it hid the move
        import secure_storage
        client, report, left = client
        move = {'moveId': 'site-a:TEST-MACHINE', 'phase': 'switched',
                'source': 'site-a', 'target': 'test-site'}
        reads = iter([{'site_id': 'test-site', 'move': move}])
        store = secure_storage.SecureStorage.__new__(secure_storage.SecureStorage)
        store._load_data = lambda: next(reads, {})
        mock_auth_manager.storage = store

        client._on_connected()

        left.assert_not_called()
        assert client._removed is False

    def test_a_refusal_while_a_move_is_followed_is_not_a_removal(self, client, mock_rest_client):
        # once the server has switched the move and before the new tokens are
        # stored, a removal from the old site reads like one here: the store
        # still names that site, with no move
        import site_move_commands
        client, report, left = client

        with site_move_commands._follow_lock:
            client._on_connected()

        left.assert_not_called()
        assert not self._read_machine_doc(mock_rest_client)
        report.assert_called()

    def test_a_store_that_raises_holds_the_removal_back(self, client, storage):
        client, report, left = client
        storage.get_site_and_move.side_effect = OSError('held open')

        client._on_connected()

        left.assert_not_called()
        report.assert_called()

    @pytest.mark.parametrize('error', [_refused(), requests.exceptions.ConnectionError('offline')])
    def test_a_read_that_fails_holds_the_removal_back(self, client, mock_rest_client, error):
        client, report, left = client
        mock_rest_client.get_document.side_effect = error

        client._on_connected()

        left.assert_not_called()
        assert client._removed is False
        report.assert_called()

    def test_a_config_naming_another_site_reports_the_refusal(self, client):
        # _on_removed_from_site holds a move's old site back; the refusal is
        # then an ordinary error
        client, report, left = client

        with patch('firebase_client.shared_utils.read_config',
                   side_effect=lambda keys=None, **_: 'site-b' if keys == ['firebase', 'site_id'] else None):
            client._on_connected()

        left.assert_not_called()
        report.assert_called()


def _join_inventory_syncs():
    """Wait out every start-up inventory sync's thread."""
    for thread in threading.enumerate():
        if thread.name == 'InventorySync':
            thread.join(timeout=5)


class TestStartUpInventoryWaitsForTheMachineDoc:
    """The start-up installed-software sync ran once, from start(). On a moved
    machine's new site the machine doc appears only at the move's confirm and
    writes before it are refused, so that sync was lost and nothing ran it
    again. It starts on the first heartbeat that lands: the doc exists then."""

    METRICS = {'memory': {}, 'processes': {}}

    @pytest.fixture
    def machine_ref(self, mock_rest_client):
        """The machine doc's reference, as presence and the heartbeat reach it."""
        return (mock_rest_client.collection.return_value.document.return_value
                .collection.return_value.document.return_value)

    @pytest.fixture
    def client(self, firebase_client):
        """A client whose start() runs no threads of its own but the
        inventory sync's; yields (client, the syncs it ran)."""
        synced = []
        manager = firebase_client.connection_manager
        manager._state = ConnectionState.CONNECTED
        with patch.object(manager, 'report_error'), \
             patch.object(manager, 'start_watchdog'), \
             patch.object(manager, '_restart_all_threads'), \
             patch.object(firebase_client, '_slow_command_worker_loop'), \
             patch.object(firebase_client, '_metrics_loop'), \
             patch.object(firebase_client, '_seed_seen_commands'), \
             patch.object(firebase_client, '_fetch_site_metadata'), \
             patch.object(firebase_client, '_ensure_profile', return_value=None), \
             patch.object(firebase_client, '_ensure_display_profile', return_value=None), \
             patch.object(firebase_client, '_sync_software_inventory',
                          side_effect=lambda force=False: synced.append(force)), \
             patch('firebase_client.shared_utils.get_system_metrics', return_value=self.METRICS):
            yield firebase_client, synced
        _join_inventory_syncs()

    def test_a_start_whose_heartbeat_lands_syncs_the_inventory_once(self, client):
        client, synced = client

        client.start()
        client._upload_metrics(self.METRICS)
        _join_inventory_syncs()

        assert synced == [True]

    def test_a_start_whose_writes_are_refused_syncs_once_a_heartbeat_lands(self, client, machine_ref):
        # a moved machine on its new site, before the move's confirm
        client, synced = client
        machine_ref.set.side_effect = _refused()
        machine_ref.update.side_effect = _refused()

        client.start()
        client._upload_metrics(self.METRICS)
        _join_inventory_syncs()
        assert synced == []

        # the confirm made the doc
        machine_ref.set.side_effect = None
        machine_ref.update.side_effect = None
        client._upload_metrics(self.METRICS)
        client._upload_metrics(self.METRICS)
        _join_inventory_syncs()

        assert synced == [True]
