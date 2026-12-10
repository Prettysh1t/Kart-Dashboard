import os

# Render gives you a PORT env var; you must bind to it on 0.0.0.0
bind = f"0.0.0.0:{os.environ.get('PORT', '10000')}"

# Free instance = 512 MB RAM, 0.1 CPU → keep workers low
workers = 1        # was 2: your app must run as ONE process
threads = 8        # was 2: each open browser tab holds one thread for the live stream
timeout = 120          # helps with cold starts and slow first DB connections
keepalive = 5

accesslog = "-"        # logs show up in the Render dashboard
errorlog = "-"
loglevel = "info"
