"""Synthetic OIDC client experiment. No server, application imports or real credentials."""

from dataclasses import dataclass, field
from secrets import compare_digest, token_urlsafe
from threading import Lock
from time import time

import httpx
from authlib.integrations.base_client.errors import OAuthError
from authlib.integrations.httpx_client import OAuth2Client
from joserfc import jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet
from joserfc.jwt import JWTClaimsRegistry

ISSUER = "https://provider.invalid"
CALLBACK = "https://client.invalid/callback"
CLIENT_ID = "fixture-client"


class Rejected(Exception):
    """The experiment did not establish an eligible identity."""


@dataclass(frozen=True)
class Staff:
    role: str
    active: bool = True


@dataclass
class Attempt:
    state: str
    nonce: str
    verifier: str
    expires_at: float
    consumed: bool = False
    lock: Lock = field(default_factory=Lock, repr=False)


class Spike:
    def __init__(self, transport: httpx.MockTransport, staff: dict[int, Staff]):
        if not isinstance(transport, httpx.MockTransport):
            raise TypeError("Only a synthetic provider is supported")
        self.transport = transport
        self.staff = staff
        self.client = OAuth2Client(
            CLIENT_ID,
            "fixture-credential",
            scope="openid profile",
            redirect_uri=CALLBACK,
            code_challenge_method="S256",
            token_endpoint_auth_method="client_secret_basic",
            transport=transport,
            trust_env=False,
            timeout=3.0,
        )

    def start(self) -> tuple[str, Attempt]:
        attempt = Attempt(
            token_urlsafe(32), token_urlsafe(32), token_urlsafe(48), time() + 120
        )
        url, _ = self.client.create_authorization_url(
            ISSUER + "/auth",
            response_type="code",
            state=attempt.state,
            nonce=attempt.nonce,
            code_verifier=attempt.verifier,
        )
        return url, attempt

    def finish(
        self, attempt: Attempt, *, code: str, state: str, callback_uri: str
    ) -> Staff:
        with attempt.lock:
            if (
                attempt.consumed
                or time() >= attempt.expires_at
                or not state.isascii()
                or not compare_digest(state, attempt.state)
                or callback_uri != CALLBACK
                or not code
            ):
                raise Rejected("Invalid callback or attempt")
            attempt.consumed = True

        try:
            token = self.client.fetch_token(
                ISSUER + "/token",
                grant_type="authorization_code",
                code=code,
                code_verifier=attempt.verifier,
            )
            with httpx.Client(
                transport=self.transport, trust_env=False, timeout=3.0
            ) as jwks:
                response = jwks.get(ISSUER + "/jwks")
            response.raise_for_status()
            claims = jwt.decode(
                token["id_token"],
                KeySet.import_key_set(response.json()),
                algorithms=["RS256"],
            ).claims
            JWTClaimsRegistry(
                iss={"essential": True, "value": ISSUER},
                aud={"essential": True, "value": CLIENT_ID},
                sub={"essential": True},
                exp={"essential": True},
                iat={"essential": True},
                nonce={"essential": True, "value": attempt.nonce},
            ).validate(claims)
        except (
            httpx.HTTPError,
            OAuthError,
            JoseError,
            KeyError,
            TypeError,
            ValueError,
        ):
            raise Rejected("Provider response could not be verified") from None

        # The official example uses a scalar audience and distinct string subject.
        if (
            claims["aud"] != CLIENT_ID
            or claims.get("azp", CLIENT_ID) != CLIENT_ID
            or not isinstance(claims["sub"], str)
            or not claims["sub"]
            or claims["exp"] <= time()
        ):
            raise Rejected("Unexpected identity token claims")
        telegram_id = claims.get("id")
        if type(telegram_id) is not int or not 0 < telegram_id < 2**63:
            raise Rejected("Missing or invalid Telegram ID")
        staff = self.staff.get(telegram_id)
        if staff is None or not staff.active or staff.role not in {"admin", "waiter"}:
            raise Rejected("No eligible staff record")
        return staff
