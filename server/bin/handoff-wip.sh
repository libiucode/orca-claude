#!/usr/bin/env python3
"""Cross-account handoff was retired in 2.9. Recover the source task by receipt."""
import json
import sys
if __name__ == "__main__":
    print(json.dumps({"ok":False,"error":"cross_node_handoff_disabled",
                      "hint":"Retrieve the original run by its verified receipt."}))
    sys.exit(2)
