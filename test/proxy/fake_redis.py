class DictRedis:
    """A Redis kept in a dict, for tests that follow keys across calls (gateways, calls, pairing codes)."""

    def __init__(self, entries=None):
        self.values = dict(entries or {})

    def get(self, key):
        return self.values.get(key)

    def set(self, key, value):
        self.values[key] = value

    def setex(self, key, seconds, value):
        self.values[key] = value

    def delete(self, key):
        self.values.pop(key, None)

    def exists(self, key):
        return key in self.values

    def scan_iter(self, match="*"):
        prefix = match.rstrip("*")
        return [k for k in list(self.values) if k.startswith(prefix)]

    def incr(self, key):
        self.values[key] = int(self.values.get(key) or 0) + 1
        return self.values[key]

    def expire(self, key, seconds):
        return True
