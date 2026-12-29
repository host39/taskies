# Taskies With Authelia

[Set up the Authelia OpenID Connect client](./env.md#openid-connect) for browser, desktop, Android and MCP sign-in. If a browser should also sign in through an existing Authelia portal, [enable forward auth](./env.md#forward-auth) on the same origin as the Taskies web app and API. OpenID Connect and forward auth create separate Taskies identities.

The examples use the combined [Taskies container](./deployment-container.md). Replace both example domains and configure HTTPS on the proxy. Use separate private network connections from the proxy to Taskies and Authelia. Publish only the proxy and set `AUTH_FORWARD_PROXIES` to the proxy peer address Taskies sees. The examples forward the portal's user and display name only on the Taskies forward auth endpoints. Taskies checks its own bearer sessions on the rest of the API.

## Docker Compose With Caddy

Prepare a PostgreSQL database and Taskies environment as in [Container Deployment](./deployment-container.md#run). Set `AUTH_PUBLIC_URL=https://tasks.example.com`, `AUTH_METHODS=oidc,forward`, `AUTH_OIDC_ISSUER=https://auth.example.com`, and the matching client ID. Set `AUTH_FORWARD_PROVIDER=authelia` and use the example's `172.30.54.2` for `AUTH_FORWARD_PROXIES` and `AUTH_TRUSTED_PROXIES`, or pick a free subnet and use its proxy address in both settings.

Prepare the [Authelia configuration](https://www.authelia.com/configuration/prologue/introduction/) in `./authelia`, including its user backend, storage, session cookie domain, secrets, and public client. The portal and app must use hosts within that cookie domain. For this combined setup, register Android’s callback as `https://tasks.example.com/api/oidc/app`, using the same origin as `AUTH_PUBLIC_URL`. Keep `taskies.env` and the Authelia files private. Set `TASKIES_IMAGE`, `AUTHELIA_IMAGE`, and `CADDY_IMAGE` to verified image references.

Save as `compose.yaml`:

```yaml
services:
  taskies:
    image: ${TASKIES_IMAGE:?Set a verified Taskies image}
    env_file: taskies.env
    environment:
      HOST: 0.0.0.0
    networks: [taskies_private]
    volumes:
      - taskies_data:/data

  authelia:
    image: ${AUTHELIA_IMAGE:?Set a verified Authelia image}
    volumes:
      - ./authelia:/config
    networks: [portal_private]

  caddy:
    image: ${CADDY_IMAGE:?Set a verified Caddy image}
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
    networks:
      taskies_private:
        ipv4_address: 172.30.54.2
      portal_private: {}

networks:
  taskies_private:
    ipam:
      config:
        - subnet: 172.30.54.0/28
  portal_private: {}

volumes:
  taskies_data:
  caddy_data:
```

Save as `Caddyfile`:

```caddyfile
auth.example.com {
  reverse_proxy authelia:9091
}

tasks.example.com {
  route {
    request_header -Remote-User
    request_header -Remote-Name
    request_header -Remote-Email
    request_header -Remote-Groups

    @web not path /api /api/* /health /health/* /.well-known/assetlinks.json
    forward_auth @web authelia:9091 {
      uri /api/authz/forward-auth
      header_up -Authorization
      header_up -Proxy-Authorization
    }
    @exchange path /api/auth/forward/*
    forward_auth @exchange authelia:9091 {
      uri /api/authz/forward-auth
      header_up -Authorization
      header_up -Proxy-Authorization
      copy_headers Remote-User Remote-Name
    }

    reverse_proxy taskies:3000
  }
}
```

Run `docker compose config --quiet` to validate the wiring before starting the deployment. DNS must resolve both hosts to the proxy, and the Taskies container needs to reach the HTTPS issuer and PostgreSQL. If you only use OpenID Connect, remove the Taskies site's two `forward_auth` directives and set `AUTH_METHODS=oidc` with the forward auth settings unset.

## Traefik

Add this fragment to the [Traefik file provider](https://doc.traefik.io/traefik/providers/file/) on the HTTPS edge proxy. Configure your certificate resolver or certificate store and the Authelia host separately. Set `AUTH_FORWARD_PROXIES` to Traefik's peer address on the Taskies network.

```yaml
http:
  routers:
    taskies-forward:
      rule: "Host(`tasks.example.com`) && PathPrefix(`/api/auth/forward/`)"
      entryPoints: [websecure]
      priority: 100
      tls: {}
      middlewares: [taskies-scrub, taskies-exchange]
      service: taskies
    taskies-api:
      rule: >-
        Host(`tasks.example.com`) && (Path(`/api`) || PathPrefix(`/api/`) ||
        Path(`/health`) || PathPrefix(`/health/`) || Path(`/.well-known/assetlinks.json`))
      entryPoints: [websecure]
      priority: 50
      tls: {}
      middlewares: [taskies-scrub]
      service: taskies
    taskies-web:
      rule: "Host(`tasks.example.com`)"
      entryPoints: [websecure]
      priority: 10
      tls: {}
      middlewares: [taskies-scrub, taskies-portal]
      service: taskies
  middlewares:
    taskies-scrub:
      headers:
        customRequestHeaders:
          Remote-User: ""
          Remote-Name: ""
          Remote-Email: ""
          Remote-Groups: ""
    taskies-portal:
      forwardAuth:
        address: http://authelia:9091/api/authz/forward-auth
        trustForwardHeader: false
        authRequestHeaders: [Cookie]
    taskies-exchange:
      forwardAuth:
        address: http://authelia:9091/api/authz/forward-auth
        trustForwardHeader: false
        authRequestHeaders: [Cookie]
        authResponseHeaders: [Remote-User, Remote-Name]
  services:
    taskies:
      loadBalancer:
        servers:
          - url: http://taskies:3000
```

## nginx

Use nginx with the [`auth_request` module](https://nginx.org/en/docs/http/ngx_http_auth_request_module.html) at the HTTPS edge. Configure the Authelia host separately and use its `auth-request` endpoint. The portal sends the browser redirect in the authorization response's `Location` header. Set `AUTH_FORWARD_PROXIES` to the nginx peer address on the Taskies network.

Include these rules inside the TLS `server` block for `tasks.example.com`:

```nginx
location = /_taskies_authelia {
    internal;
    proxy_pass http://authelia:9091/api/authz/auth-request;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Authorization "";
    proxy_set_header Proxy-Authorization "";
    proxy_set_header X-Original-Method $taskies_original_method;
    proxy_set_header X-Original-URL https://tasks.example.com$request_uri;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Host tasks.example.com;
    proxy_set_header Remote-User "";
    proxy_set_header Remote-Name "";
    proxy_set_header Remote-Email "";
    proxy_set_header Remote-Groups "";
}

location ^~ /api/auth/forward/ {
    set $taskies_original_method $request_method;
    auth_request /_taskies_authelia;
    auth_request_set $taskies_portal_url $upstream_http_location;
    auth_request_set $taskies_user $upstream_http_remote_user;
    auth_request_set $taskies_name $upstream_http_remote_name;
    error_page 401 =302 $taskies_portal_url;

    include /etc/nginx/taskies-upstream.conf;
    proxy_set_header Remote-User $taskies_user;
    proxy_set_header Remote-Name $taskies_name;
    proxy_pass http://taskies:3000;
}

location ~ ^/(?:api(?:/|$)|health(?:/|$)|\.well-known/assetlinks\.json$) {
    include /etc/nginx/taskies-upstream.conf;
    proxy_set_header Remote-User "";
    proxy_set_header Remote-Name "";
    proxy_pass http://taskies:3000;
}

location / {
    set $taskies_original_method $request_method;
    auth_request /_taskies_authelia;
    auth_request_set $taskies_portal_url $upstream_http_location;
    error_page 401 =302 $taskies_portal_url;

    include /etc/nginx/taskies-upstream.conf;
    proxy_set_header Remote-User "";
    proxy_set_header Remote-Name "";
    proxy_pass http://taskies:3000;
}
```

Save the shared upstream headers as `/etc/nginx/taskies-upstream.conf`. Keep the include in each upstream location because location-level header settings replace inherited settings.

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header Remote-Email "";
proxy_set_header Remote-Groups "";
proxy_intercept_errors off;
```

## Verify Sign-In

Open the web app in a fresh browser and sign in through the portal. Use **Sign in with Single Sign-On** and follow the [first administrator setup](./env.md#forward-auth) on a fresh Taskies server. Verify sync after signing in. The [live Authelia fixture](../apps/api/tests/authelia/README.md) runs this flow through Caddy and separately covers browser OpenID Connect and hosted MCP sign-in.

Sign in to installed clients using OpenID Connect. Their Taskies account uses the API origin and the [registered app callback](./env.md#openid-connect). Make sure the issuer's HTTPS certificate is trusted by both the system browser and the installed app.
