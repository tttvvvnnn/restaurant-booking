from time import time
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from joserfc import jwt
from joserfc.jwk import RSAKey
from spike import CALLBACK, CLIENT_ID, ISSUER, Rejected, Spike, Staff


@pytest.fixture(scope="module")
def keys():
    return (
        RSAKey.generate_key(2048, parameters={"kid": "fixture"}, private=True),
        RSAKey.generate_key(2048, parameters={"kid": "fixture"}, private=True),
    )


@pytest.fixture
def flow(keys):
    trusted, other = keys
    staff = {
        123: Staff("waiter"),
        999: Staff("admin"),
        456: Staff("admin", active=False),
    }
    calls = []
    claims = {}
    conditions = set()

    def provider(request):
        calls.append(request)
        if "offline" in conditions:
            raise httpx.ConnectError("fixture offline", request=request)
        if request.url.path == "/token":
            if "provider-denial" in conditions:
                return httpx.Response(400, json={"error": "invalid_grant"})
            form = parse_qs(request.content.decode())
            assert form == {
                "grant_type": ["authorization_code"],
                "code": ["fixture-code"],
                "redirect_uri": [CALLBACK],
                "code_verifier": [attempt.verifier],
            }
            assert request.headers["authorization"].startswith("Basic ")
            key = other if "wrong-key" in conditions else trusted
            return httpx.Response(
                200,
                json={
                    "access_token": "fixture-access",
                    "token_type": "Bearer",
                    "id_token": jwt.encode(
                        {"alg": "RS256", "kid": "fixture"}, claims, key
                    ),
                },
            )
        assert request.url.path == "/jwks"
        assert "authorization" not in request.headers
        return httpx.Response(200, json={"keys": [trusted.as_dict(private=False)]})

    spike = Spike(httpx.MockTransport(provider), staff)
    url, attempt = spike.start()
    now = int(time())
    claims.update(
        iss=ISSUER,
        aud=CLIENT_ID,
        sub="999",
        nonce=attempt.nonce,
        iat=now - 10,
        exp=now + 90,
        id=123,
        role="admin",
        preferred_username="fixture-admin",
        name="Fixture Admin",
    )
    try:
        yield spike, url, attempt, claims, conditions, calls
    finally:
        spike.client.close()


def finish(flow, **overrides):
    spike, _, attempt, *_ = flow
    fields = {"state": attempt.state, "callback_uri": CALLBACK, "code": "fixture-code"}
    return spike.finish(attempt, **(fields | overrides))


def test_valid_pkce_and_distinct_id_and_sub_use_staff_role(flow):
    _, url, attempt, _, _, calls = flow
    parts = urlsplit(url)
    assert parts.scheme == "https"
    assert parts.path == "/auth"
    query = parse_qs(parts.query)
    assert query == {
        "response_type": ["code"],
        "client_id": [CLIENT_ID],
        "redirect_uri": [CALLBACK],
        "scope": ["openid profile"],
        "state": [attempt.state],
        "nonce": [attempt.nonce],
        "code_challenge_method": ["S256"],
        "code_challenge": query["code_challenge"],
    }
    assert len(query["code_challenge"][0]) == 43
    assert attempt.verifier not in url
    assert finish(flow) == Staff("waiter")
    assert [r.url.path for r in calls] == ["/token", "/jwks"]


@pytest.mark.parametrize("condition", ["wrong-key", "offline", "provider-denial"])
def test_failed_provider_attempt_cannot_be_reused(flow, condition):
    flow[4].add(condition)
    with pytest.raises(Rejected, match="Provider response"):
        finish(flow)
    with pytest.raises(Rejected, match="Invalid callback"):
        finish(flow)


@pytest.mark.parametrize(
    "field,value",
    [
        ("iss", "https://other.invalid"),
        ("aud", "other-client"),
        ("azp", "other-client"),
        ("sub", ""),
        ("exp", 1),
        ("nonce", "different"),
        ("id", 321),
        ("id", 456),
        ("id", True),
        ("id", "123"),
    ],
)
def test_unacceptable_claims_or_missing_or_blocked_staff(flow, field, value):
    spike, _, _, claims, *_ = flow
    claims[field] = value
    before = spike.staff.copy()
    with pytest.raises(Rejected):
        finish(flow)
    assert spike.staff == before


@pytest.mark.parametrize("field", ["id", "nonce", "exp", "sub"])
def test_missing_claim_does_not_fall_back_to_sub_username_or_name(flow, field):
    del flow[3][field]
    with pytest.raises(Rejected):
        finish(flow)


@pytest.mark.parametrize(
    "override",
    [
        {"state": "other-state"},
        {"callback_uri": CALLBACK + "/"},
        {"callback_uri": "https://different.invalid/callback"},
    ],
)
def test_bad_callback_does_not_contact_provider(flow, override):
    with pytest.raises(Rejected, match="Invalid callback"):
        finish(flow, **override)
    assert flow[5] == []


def test_successful_attempt_is_single_use(flow):
    finish(flow)
    with pytest.raises(Rejected, match="Invalid callback"):
        finish(flow)
    assert len(flow[5]) == 2


def test_expired_attempt_is_rejected_before_provider_request(flow):
    flow[2].expires_at = 0
    with pytest.raises(Rejected, match="Invalid callback"):
        finish(flow)
    assert flow[5] == []
