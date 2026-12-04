import json

from app.main import app

print(json.dumps(app.openapi(), ensure_ascii=True, indent=2, sort_keys=True))
