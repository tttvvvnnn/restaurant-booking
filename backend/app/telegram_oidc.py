"""Telegram's fixed OAuth endpoints and RS256 identity verification."""
from dataclasses import dataclass
from time import time

import httpx2
from authlib.integrations.base_client.errors import OAuthError
from authlib.integrations.httpx_client import OAuth2Client
from joserfc import jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet
from joserfc.jwt import JWTClaimsRegistry

from app.desktop_config import DesktopConfig

ISSUER = "https://oauth.telegram.org"


class OIDCRejected(Exception):
    pass


@dataclass(frozen=True)
class TelegramIdentity:
    telegram_id: int
    subject: str


def oauth_client(config: DesktopConfig) -> OAuth2Client:
    return OAuth2Client(
        config.client_id,
        config.client_secret,
        scope="openid profile",
        redirect_uri=config.callback,
        code_challenge_method="S256",
        token_endpoint_auth_method="client_secret_basic",
        timeout=5.0,
        trust_env=False,
    )


def authorization_url(config: DesktopConfig, state: str, verifier: str, nonce: str) -> str:
    with oauth_client(config) as client:
        url, _ = client.create_authorization_url(
            ISSUER + "/auth",
            response_type="code",
            code_verifier=verifier,
            state=state,
            nonce=nonce,
        )
    return url


def telegram_id_as_int(value: object) -> int:
    if isinstance(value, str) and value.isascii() and value.isdecimal():
        digits = value.lstrip("0")
        if not 1 <= len(digits) <= 19:
            raise OIDCRejected()
        value = int(digits)
    if type(value) is not int or not 0 < value < 2**63:
        raise OIDCRejected()
    return value


def validate_id_token(
    raw: str, keys: KeySet, config: DesktopConfig, nonce: str
) -> TelegramIdentity:
    try:
        if not isinstance(raw, str) or not 1 <= len(raw) <= 16384:
            raise OIDCRejected()
        claims = jwt.decode(raw, keys, algorithms=["RS256"]).claims
        JWTClaimsRegistry(
            iss={"essential": True, "value": ISSUER},
            aud={"essential": True, "value": config.client_id},
            sub={"essential": True},
            exp={"essential": True},
            iat={"essential": True},
            nonce={"essential": True, "value": nonce},
        ).validate(claims)
        now = time()
        telegram_id, subject = claims.get("id"), claims["sub"]
        if (
            claims["aud"] != config.client_id
            or claims.get("azp", config.client_id) != config.client_id
            or not isinstance(subject, str)
            or not 0 < len(subject) <= 255
            or type(claims["iat"]) is not int
            or type(claims["exp"]) is not int
            or not now - 300 <= claims["iat"] <= now + 30
            or not claims["exp"] > max(claims["iat"], now)
        ):
            raise OIDCRejected()
        return TelegramIdentity(telegram_id_as_int(telegram_id), subject)
    except (JoseError, ValueError, TypeError, KeyError) as error:
        raise OIDCRejected() from error


def exchange(config: DesktopConfig, code: str, verifier: str, nonce: str) -> TelegramIdentity:
    try:
        with oauth_client(config) as client:
            token = client.fetch_token(
                ISSUER + "/token",
                grant_type="authorization_code",
                code=code,
                code_verifier=verifier,
            )
        # Do not let the OAuth client attach the access token to the public JWKS request.
        with httpx2.Client(timeout=5.0, trust_env=False) as client:
            response = client.get(ISSUER + "/.well-known/jwks.json")
            response.raise_for_status()
            keys = KeySet.import_key_set(response.json())
        return validate_id_token(token["id_token"], keys, config, nonce)
    except (httpx2.HTTPError, OAuthError, JoseError, ValueError, TypeError, KeyError) as error:
        raise OIDCRejected() from error
