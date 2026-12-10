# donakawa-oauth-lambda

OAuth external API Lambda for Donakawa authentication.

## Runtime

Use Node.js 20 or newer.

## Handler

```text
index.handler
```

## Environment variables

```text
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_CALLBACK_URL=...
KAKAO_CLIENT_ID=...
KAKAO_REDIRECT_URI=...
KAKAO_CLIENT_SECRET=...
KAKAO_ADMIN_KEY=...
APPLE_CLIENT_ID=com.donakawa.app
APPLE_TEAM_ID=...
APPLE_KEY_ID=...
APPLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

`KAKAO_CLIENT_SECRET` and `KAKAO_ADMIN_KEY` are optional.

`APPLE_CLIENT_ID` accepts a comma-separated list (e.g. app bundle ID and a Services ID).
Identity tokens are accepted for any listed ID; the first one is used as `client_id`
for code exchange and token revocation. `APPLE_PRIVATE_KEY` is the content of the
`AuthKey_<KEY_ID>.p8` file, with line breaks written as `\n`.

## Requests

Google user info:

```json
{
  "provider": "GOOGLE",
  "action": "GET_USER_INFO",
  "code": "authorization-code"
}
```

Kakao user info:

```json
{
  "provider": "KAKAO",
  "action": "GET_USER_INFO",
  "code": "authorization-code"
}
```

Kakao unlink:

```json
{
  "provider": "KAKAO",
  "action": "UNLINK_USER",
  "kakaoUid": "123456"
}
```

Apple user info (verifies the identity token from Sign in with Apple):

```json
{
  "provider": "APPLE",
  "action": "GET_USER_INFO",
  "identityToken": "eyJraWQiOi..."
}
```

Apple authorization code exchange (returns `refreshToken`):

```json
{
  "provider": "APPLE",
  "action": "EXCHANGE_CODE",
  "authorizationCode": "c1a2b3..."
}
```

Apple token revoke (call on account deletion):

```json
{
  "provider": "APPLE",
  "action": "REVOKE_TOKEN",
  "token": "apple-refresh-token"
}
```
