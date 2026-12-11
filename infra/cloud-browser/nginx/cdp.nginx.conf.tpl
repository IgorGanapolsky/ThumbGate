# Token-gated gateway in front of Chromium's DevTools (CDP) port. Anything without the exact
# bearer token gets a bare 404. Chromium itself only listens on 127.0.0.1:9222.
worker_processes 1;
pid /tmp/cdp-nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 256; }
http {
  map_hash_bucket_size 128;
  access_log off;
  client_body_temp_path /tmp/nginx-body;
  proxy_temp_path /tmp/nginx-proxy;
  fastcgi_temp_path /tmp/nginx-fcgi;
  uwsgi_temp_path /tmp/nginx-uwsgi;
  scgi_temp_path /tmp/nginx-scgi;
  limit_req_zone $binary_remote_addr zone=cdp:1m rate=30r/s;
  map $http_upgrade $connection_upgrade { default upgrade; '' close; }
  map $http_authorization $cdp_ok { default 0; "Bearer ${CDP_TOKEN}" 1; }
  server {
    listen ${PORT};
    server_name _;
    location / {
      limit_req zone=cdp burst=60 nodelay;
      if ($cdp_ok = 0) { return 404; }
      proxy_pass http://127.0.0.1:9222;
      proxy_http_version 1.1;
      proxy_set_header Host localhost;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $connection_upgrade;
      proxy_set_header Accept-Encoding "";
      proxy_read_timeout 3600s;
      sub_filter_once off;
      sub_filter_types application/json;
      sub_filter 'ws://localhost:9222' 'wss://$host';
      sub_filter 'ws://127.0.0.1:9222' 'wss://$host';
    }
  }
}
