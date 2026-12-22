import os
from dataclasses import dataclass, field
from hashlib import sha256
from urllib.parse import urlsplit

from fastapi import Request

STAGING_ORIGIN = "https://test.admin.tvpngate.cc"
PRODUCTION_ORIGIN = "https://admin.tvpngate.cc"
CALLBACK_PATH = "/api/v1/auth/desktop/callback"
DESKTOP_COOKIE = "__Host-booking-desktop"
BINDING_COOKIE = "__Host-booking-oidc"
SMOKE_COOKIE = "__Host-booking-oidc-proof"


@dataclass(frozen=True)
class DesktopConfig:
    mode: str
    origin: str
    client_id: str
    client_secret: str = field(repr=False)

    @property
    def callback(self) -> str:
        return self.origin + CALLBACK_PATH


def desktop_config(request: Request) -> DesktopConfig | None:
    mode = os.getenv("DESKTOP_AUTH_MODE", "off")
    origin = os.getenv("DESKTOP_AUTH_ORIGIN", "")
    environment = os.getenv("BOOKING_DEPLOY_ENV")
    allowed_origin = {
        "restaurant-booking-staging": STAGING_ORIGIN,
        "restaurant-booking": PRODUCTION_ORIGIN,
    }.get(environment or "")
    if origin != allowed_origin or request.url.netloc != urlsplit(origin).netloc:
        return None
    if mode == "smoke" and origin != STAGING_ORIGIN:
        return None
    if mode == "enabled" and os.getenv("DESKTOP_OIDC_VERIFIED") != "true":
        return None
    if mode not in {"smoke", "enabled"}:
        return None
    client_id = os.getenv("TELEGRAM_OIDC_CLIENT_ID", "")
    client_secret = os.getenv("TELEGRAM_OIDC_CLIENT_SECRET", "")
    if not client_id or not client_secret or len(client_id) > 128:
        return None
    return DesktopConfig(mode, origin, client_id, client_secret)


def digest(value: str) -> str:
    return sha256(value.encode()).hexdigest()
