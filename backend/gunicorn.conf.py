import os

# Render gives you a PORT env var; you must bind to it on 0.0.0.0
bind = f"0.0.0.0:{os.environ.get('PORT', '10000')}"

# Free instance = 512 MB RAM, 0.1 CPU → keep workers low
workers = int(os.environ.get("WEB_CONCURRENCY", 2))
threads = 2
timeout = 120          # helps with cold starts and slow first DB connections
keepalive = 5

accesslog = "-"        # logs show up in the Render dashboard
errorlog = "-"
loglevel = "info"
