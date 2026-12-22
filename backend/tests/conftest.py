from collections.abc import Callable

import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture
def mini_client(monkeypatch: pytest.MonkeyPatch) -> Callable[[], TestClient]:
    origin = "http://testserver"
    monkeypatch.setenv("PUBLIC_URL", origin)
    return lambda: TestClient(app, base_url=origin, headers={"Origin": origin})
