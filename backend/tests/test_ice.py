"""TURN credentials: requested per participant, sent only in the room welcome, and the room
still opens when Cloudflare can't be reached."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
from pydantic import SecretStr

from app.core.config import get_settings
from app.realtime import ice

STUN = {"urls": ["stun:stun.l.google.com:19302"]}
CF_RESPONSE = {
    "iceServers": [
        {"urls": ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"]},
        {
            "urls": [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turn:turn.cloudflare.com:53?transport=udp",
                "turns:turn.cloudflare.com:443?transport=tcp",
            ],
            "username": "u-123",
            "credential": "c-456",
            "unexpected": "dropped",
        },
    ]
}


@pytest.fixture
def turn() -> Iterator[list[httpx.Request]]:
    """Configure a TURN key and record the requests sent to Cloudflare."""
    settings = get_settings()
    saved = (
        settings.ice_servers,
        settings.turn_cloudflare_key_id,
        settings.turn_cloudflare_key_token,
    )
    settings.ice_servers = [STUN]
    settings.turn_cloudflare_key_id = "key-id-1"
    settings.turn_cloudflare_key_token = SecretStr("key-secret-1")
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json=CF_RESPONSE)

    ice.set_transport(httpx.MockTransport(handler))
    yield seen
    ice.set_transport(None)
    (
        settings.ice_servers,
        settings.turn_cloudflare_key_id,
        settings.turn_cloudflare_key_token,
    ) = saved


def run(ident: str = "a" * 40) -> list[dict[str, Any]]:
    return asyncio.run(ice.ice_servers_for(ident))


def test_without_a_turn_key_only_static_servers_are_used() -> None:
    settings = get_settings()
    saved = settings.ice_servers
    settings.ice_servers = [STUN]
    ice.set_transport(httpx.MockTransport(lambda r: pytest.fail("no request expected")))
    try:
        assert run() == [STUN]
    finally:
        ice.set_transport(None)
        settings.ice_servers = saved


def test_turn_credentials_are_requested_and_cleaned(turn: list[httpx.Request]) -> None:
    servers = run()
    assert len(turn) == 1
    req = turn[0]
    assert req.method == "POST"
    assert str(req.url) == (
        "https://rtc.live.cloudflare.com/v1/turn/keys/key-id-1/credentials/generate-ice-servers"
    )
    assert req.headers["authorization"] == "Bearer key-secret-1"
    body = json.loads(req.content)
    assert body == {"ttl": get_settings().turn_ttl_seconds, "customIdentifier": "a" * 32}
    assert servers == [
        {"urls": ["stun:stun.cloudflare.com:3478"]},
        {
            "urls": [
                "turn:turn.cloudflare.com:3478?transport=udp",
                "turns:turn.cloudflare.com:443?transport=tcp",
            ],
            "username": "u-123",
            "credential": "c-456",
        },
        STUN,
    ]


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(500, text="oops"),
        httpx.Response(201, json={"iceServers": [{"urls": ["stun:stun.cloudflare.com:3478"]}]}),
        httpx.Response(201, text="not json"),
    ],
)
def test_cloudflare_failures_fall_back_to_static_servers(
    turn: list[httpx.Request], response: httpx.Response
) -> None:
    ice.set_transport(httpx.MockTransport(lambda r: response))
    assert run() == [STUN]


def test_unreachable_cloudflare_falls_back(turn: list[httpx.Request]) -> None:
    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectTimeout("timed out", request=request)

    ice.set_transport(httpx.MockTransport(down))
    assert run() == [STUN]
