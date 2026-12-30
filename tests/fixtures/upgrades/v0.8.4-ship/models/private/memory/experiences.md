{
  "experiences": [
    {
      "id": "legacy-mem-1",
      "type": "ship-memory",
      "data": {
        "fact": "memory survives upgrade"
      },
      "timestamp": 1700000000000,
      "vector": []
    },
    {
      "id": "legacy-mem-tainted",
      "type": "ship-memory",
      "data": {
        "fact": "quarantined row survives upgrade"
      },
      "timestamp": 1700000000001,
      "vector": [],
      "taint": {
        "source": "legacy:evil",
        "trust": "untrusted",
        "sessionId": "upgrade-fixture",
        "fetchedAt": 1700000000000
      },
      "quarantined": true
    }
  ]
}
