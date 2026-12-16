"""ICE servers handed to browsers for WebRTC: static ones plus short-lived TURN credentials.

Without TURN, video only connects when the two browsers can reach each other directly
(STUN), which fails on many corporate, campus and mobile networks. With
``CANDOR_TURN_CLOUDFLARE_KEY_ID`` and ``CANDOR_TURN_CLOUDFLARE_KEY_TOKEN`` set, every
participant who joins a live room gets their own Cloudflare TURN credentials, valid for
``CANDOR_TURN_TTL_SECONDS``. They are sent only in the welcome message of the
authenticated room socket, never from an unauthenticated endpoint, because anyone holding
them can relay traffic on the organisation's account.

TURN relays the encrypted (DTLS-SRTP) media; the relay can't see or hear the interview.
If Cloudflare can't be reached, the room still opens with the static servers.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from app.core.config import get_settings

log = logging.getLogger("candor.ice")

CLOUDFLARE_URL = (
    "https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers"
)
TIMEOUT_S = 5.0

# Tests swap in an httpx.MockTransport.
_transport: httpx.AsyncBaseTransport | None = None


def set_transport(transport: httpx.AsyncBaseTransport | None) -> None:
    global _transport
    _transport = transport


def _clean(server: Any) -> dict[str, Any] | None:
    """Keep only the fields RTCPeerConnection understands, and drop port 53 URLs: DNS ports
    are commonly blocked and only slow candidate gathering."""
    if not isinstance(server, dict):
        return None
    urls = server.get("urls")
    url_list = [urls] if isinstance(urls, str) else urls
    if not isinstance(url_list, list):
        return None
    kept = [u for u in url_list if isinstance(u, str) and ":53?" not in u and not u.endswith(":53")]
    if not kept:
        return None
    out: dict[str, Any] = {"urls": kept}
    for key in ("username", "credential"):
        if isinstance(server.get(key), str):
            out[key] = server[key]
    return out


async def _cloudflare(key_id: str, token: str, ttl: int, ident: str) -> list[dict[str, Any]]:
    async with httpx.AsyncClient(transport=_transport, timeout=TIMEOUT_S) as client:
        r = await client.post(
            CLOUDFLARE_URL.format(key_id=key_id),
            headers={"Authorization": f"Bearer {token}"},
            json={"ttl": ttl, "customIdentifier": ident[:32]},
        )
    r.raise_for_status()
    servers = r.json().get("iceServers")
    if isinstance(servers, dict):  # the older single-object shape
        servers = [servers]
    if not isinstance(servers, list):
        raise ValueError("no iceServers in the response")
    cleaned = [s for s in (_clean(x) for x in servers) if s is not None]
    if not any("username" in s for s in cleaned):
        raise ValueError("no TURN credentials in the response")
    return cleaned


async def ice_servers_for(ident: str) -> list[dict[str, Any]]:
    """ICE servers for one participant joining a room. ``ident`` (e.g. the live session id)
    groups usage in Cloudflare's analytics; it must not identify a person."""
    s = get_settings()
    static = list(s.ice_servers)
    token = s.turn_cloudflare_key_token
    if not s.turn_cloudflare_key_id or token is None:
        return static
    try:
        turn = await _cloudflare(
            s.turn_cloudflare_key_id, token.get_secret_value(), s.turn_ttl_seconds, ident
        )
    except Exception as e:  # noqa: BLE001 (any failure: fall back to direct connections)
        log.warning("TURN credentials unavailable (%s); using static ICE servers", type(e).__name__)
        return static
    return turn + [srv for srv in static if srv not in turn]
