"""The phone drives a call by the id of that call: a gateway keeps its gw_id for every call, so a link
from an earlier call must not drive the next one."""
import json
import os
import sys
from unittest.mock import Mock, patch

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..')))
from fake_redis import DictRedis

from deploy.proxyAPI import proxy

pytestmark = pytest.mark.usefixtures("disable_proxy_monitor_gateways")

TOKEN = {"Authorization": "Bearer 1234"}


def idle():
    return DictRedis({"gateway:gw1": json.dumps({"gw_ip": "1.2.3.4", "gw_state": "stopped", "gw_type": "baresip"}),
                      "pairing:ABCDE": "gw1"})


def gateway_reports(redis, state="up", call_started="2026-12-09T10:00:00"):
    """What the launcher answers when the proxy asks the gateway."""
    async def monitor(gw_id, gw_ip):
        proxy.updateProgressInfo(gw_id, json.loads(redis.get(f"gateway:{gw_id}")),
                                 {"gw_state": state, "call_started": call_started, "room": "test-sip"})
    return monitor


def entry(redis):
    return json.loads(redis.get("gateway:gw1"))


class TestCallId:
    def test_a_call_gets_an_id_and_keeps_it(self):
        redis = idle()
        with patch.object(proxy, "redisClient", redis):
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "t1"})
            first = entry(redis)["call_id"]
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "t1"})
        assert entry(redis)["call_id"] == first
        assert redis.get(f"call:{first}") == "gw1"
        assert first != "gw1" and len(first) == 32

    def test_the_next_call_gets_a_new_id(self):
        redis = idle()
        with patch.object(proxy, "redisClient", redis):
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "t1"})
            first = entry(redis)["call_id"]
            # the monitor never saw the gateway between the two calls
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "t2"})
        assert entry(redis)["call_id"] != first
        assert redis.get(f"call:{first}") is None

    def test_a_stale_entry_keeps_the_id_of_the_call(self):
        """The monitor writes an entry it read before an await: the id stored meanwhile stays."""
        redis = idle()
        with patch.object(proxy, "redisClient", redis):
            stale = entry(redis)
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "t1"})
            first = entry(redis)["call_id"]
            proxy.updateProgressInfo("gw1", stale, {"gw_state": "up", "call_started": "t1"})
        assert entry(redis)["call_id"] == first

    def test_the_end_of_the_call_ends_its_id(self):
        redis = idle()
        with patch.object(proxy, "redisClient", redis):
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "t1"})
            first = entry(redis)["call_id"]
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "down"})
        assert "call_id" not in entry(redis)
        assert redis.get(f"call:{first}") is None


class TestPairing:
    def test_the_code_gives_the_id_of_the_call_the_gateway_is_in_now(self, client):
        redis = idle()
        with patch.object(proxy, "redisClient", redis), patch.object(proxy, "monitorOneGateway", gateway_reports(redis)):
            response = client.post("/pairing/resolve", json={"code": "abcde"})
        assert response.status_code == 200
        assert response.json()["data"]["gw_id"] == entry(redis)["call_id"]

    def test_a_gateway_without_a_call_is_refused(self, client):
        redis = idle()
        with patch.object(proxy, "redisClient", redis), patch.object(proxy, "monitorOneGateway", gateway_reports(redis, "down")):
            response = client.post("/pairing/resolve", json={"code": "ABCDE"})
        assert response.status_code == 404

    def test_the_link_of_the_qr_code_opens_the_remote_of_the_call(self, client):
        redis = idle()
        with patch.object(proxy, "redisClient", redis), patch.object(proxy, "monitorOneGateway", gateway_reports(redis)):
            response = client.get("/interact?pairingCode=ABCDE", follow_redirects=False)
        assert response.status_code == 302
        assert response.headers["location"].endswith(f"/interact?gwId={entry(redis)['call_id']}")

    def test_a_second_phone_gets_the_same_call(self, client):
        redis = idle()
        with patch.object(proxy, "redisClient", redis), patch.object(proxy, "monitorOneGateway", gateway_reports(redis)):
            first = client.post("/pairing/resolve", json={"code": "ABCDE"}).json()["data"]["gw_id"]
            second = client.post("/pairing/resolve", json={"code": "ABCDE"}).json()["data"]["gw_id"]
        assert first == second


def answer(body):
    response = Mock()
    response.json.return_value = body
    response.status_code = 200
    return response


class TestPhoneRoutes:
    def in_a_call(self, client):
        redis = idle()
        with patch.object(proxy, "redisClient", redis), patch.object(proxy, "monitorOneGateway", gateway_reports(redis)):
            call = client.post("/pairing/resolve", json={"code": "ABCDE"}).json()["data"]["gw_id"]
        return redis, call

    def test_commands_reach_the_launcher_under_the_gw_id(self, client):
        redis, call = self.in_a_call(client)
        with patch.object(proxy, "redisClient", redis), \
                patch("deploy.proxyAPI.proxy.proxyToGateway", return_value=answer({"status": "success"})) as relay:
            command = client.post("/command", json={"gw_id": call, "payload": {"command": "interact", "param1": "1"}})
            config = client.get(f"/ivrConfig?gw_id={call}")
        assert command.status_code == 200 and config.status_code == 200
        assert relay.call_args_list[0].args[3]["gw_id"] == "gw1"
        assert relay.call_args_list[1].args[2]["gw_id"] == "gw1"

    def test_the_id_of_an_earlier_call_drives_nothing(self, client):
        redis, call = self.in_a_call(client)
        with patch.object(proxy, "redisClient", redis), \
                patch("deploy.proxyAPI.proxy.proxyToGateway", return_value=answer({"status": "success"})) as relay:
            proxy.updateProgressInfo("gw1", entry(redis), {"gw_state": "up", "call_started": "2026-12-09T11:00:00"})
            command = client.post("/command", json={"gw_id": call, "payload": {"command": "endCall"}})
            page = client.get(f"/interact?gwId={call}", follow_redirects=False)
        assert command.status_code == 404
        assert page.headers["location"] == "/pairing"
        relay.assert_not_called()

    def test_the_gw_id_drives_the_call_only_with_the_operational_token(self, client):
        redis, _ = self.in_a_call(client)
        with patch.object(proxy, "redisClient", redis), \
                patch("deploy.proxyAPI.proxy.proxyToGateway", return_value=answer({"status": "success"})):
            without = client.post("/command", json={"gw_id": "gw1", "payload": {"command": "endCall"}})
            with_token = client.post("/command", json={"gw_id": "gw1", "payload": {"command": "endCall"}}, headers=TOKEN)
        assert without.status_code == 404
        assert with_token.status_code == 200

    def test_a_room_side_client_gets_the_id_of_the_call(self, client):
        redis, call = self.in_a_call(client)
        stored = entry(redis)
        stored["peer_uri"] = "sip:room@pcss.example"
        redis.set("gateway:gw1", json.dumps(stored))
        with patch.object(proxy, "redisClient", redis), patch.object(proxy, "roomToken", "room-secret"):
            response = client.get("/gateway_id?peer_uri=room@pcss.example", headers={"Authorization": "Bearer room-secret"})
        assert response.status_code == 200
        assert response.json()["gw_id"] == call


def test_the_pages_may_be_framed_only_by_their_own_site(client):
    for path in ("/pairing", "/interact", "/"):
        response = client.get(path)
        assert response.headers["content-security-policy"] == "frame-ancestors 'self'", path
        assert response.headers["x-frame-options"] == "SAMEORIGIN", path
