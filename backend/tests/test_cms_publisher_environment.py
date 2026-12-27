import pytest

from app.cms_publications import publisher_url


@pytest.mark.parametrize(
    ("environment", "approval", "url", "expected"),
    [
        ("restaurant-booking", "", "http://cms-publisher:4191", ""),
        ("restaurant-booking", "1", "http://cms-publisher:4191", "http://cms-publisher:4191"),
        ("restaurant-booking", "1", "https://publisher.example", ""),
        ("restaurant-booking", "1", "", ""),
        ("restaurant-booking-staging", "", "http://cms-publisher:4191", "http://cms-publisher:4191"),
        ("unknown", "1", "http://cms-publisher:4191", ""),
    ],
)
def test_publisher_environment(monkeypatch, environment, approval, url, expected):
    monkeypatch.setenv("BOOKING_DEPLOY_ENV", environment)
    monkeypatch.setenv("CMS_PRODUCTION_PUBLISHER_APPROVED", approval)
    monkeypatch.setenv("CMS_PUBLISHER_URL", url)
    assert publisher_url() == expected

