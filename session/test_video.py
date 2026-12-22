"""Exercise the installed media stack and isolate signalling errors."""

import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from aiohttp import WSMsgType
from aiortc import RTCConfiguration, RTCPeerConnection, VideoStreamTrack
from live import Source


class VideoDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def test_first_frame_after_ice(self):
        # Use two local peers, no external STUN/TURN or physical display.
        viewer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        sender = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.addAsyncCleanup(viewer.close)
        self.addAsyncCleanup(sender.close)
        viewer.addTransceiver("video", direction="recvonly")
        await viewer.setLocalDescription(await viewer.createOffer())
        if "a=candidate:" not in viewer.localDescription.sdp:
            self.skipTest("No local ICE candidates")
        await sender.setRemoteDescription(viewer.localDescription)
        sender.addTrack(VideoStreamTrack())
        await sender.setLocalDescription(await sender.createAnswer())
        await viewer.setRemoteDescription(sender.localDescription)
        try:
            frame = await asyncio.wait_for(viewer.getReceivers()[0].track.recv(), 5)
        except asyncio.TimeoutError:
            self.fail(f"No frame: ICE={sender.iceConnectionState}, "
                      f"DTLS={sender.getSenders()[0].transport.state}")
        self.assertGreater(frame.width, 0)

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
