"""A failed WebRTC offer must leave the preview subscription usable."""

import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from aiohttp import WSMsgType
from live import Source


class VideoDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def test_bad_offer_is_isolated_and_redacted(self):
        ws = MagicMock()
        ws.send_json = AsyncMock()
        source = Source(SimpleNamespace(synthetic=True, node="pc-01"), ws)
        binding = dict(nodeId="pc-01", sessionId=source.session, layoutRevision=source.rev)
        messages = [
            dict(op="open", key="grid", request=dict(binding, kind="preview.subscribe")),
            dict(op="open", key="secret-key", request=dict(binding, kind="access", mode="view"),
                 offer=dict(sdp="secret-sdp", type="invalid")),
            dict(op="ticket", key="next"),
        ]
        ws.__aiter__.return_value = [
            SimpleNamespace(type=WSMsgType.TEXT, data=json.dumps(data)) for data in messages
        ]
        with patch("live.syslog.syslog") as log:
            await source.listen()
        self.assertEqual(list(source.channels), ["grid"])
        ws.send_json.assert_any_await(dict(key="secret-key", op="ended"))
        ws.send_json.assert_awaited_with(dict(key="next", op="redeem"))
        self.assertIn("negotiation_error", str(log.call_args_list))
        self.assertNotIn("secret-", str(log.call_args_list))
