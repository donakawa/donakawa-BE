import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";

const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const DEFAULT_UPSTREAM_TIMEOUT_MS = 5000;

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

function parseEvent(event) {
  if (typeof event?.body === "string") {
    try {
      return JSON.parse(event.body);
    } catch {
      return {};
    }
  }

  return event ?? {};
}

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: {
      "content-type": "application/json",
    },
    isBase64Encoded: false,
    body: JSON.stringify(payload),
  };
}

function getRequiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new ConfigError(`${name} is required`);
  }

  return value;
}

function getSafeErrorDetail(error) {
  return {
    name: error?.name,
    message: error?.message,
    upstreamStatus: error?.status,
    upstreamError: error?.data?.error,
    upstreamErrorDescription: error?.data?.error_description,
  };
}

async function fetchJson(url, options) {
  const abortController = new AbortController();
  const timeoutMs = Number(
    process.env.OAUTH_UPSTREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_TIMEOUT_MS,
  );
  const timeout = setTimeout(() => abortController.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: abortController.signal,
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};

    if (!response.ok) {
      const error = new Error(`upstream returned ${response.status}`);
      error.status = response.status;
      error.data = data;
      throw error;
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

async function getGoogleUserInfo(code) {
  let tokens;
  try {
    const tokenParams = new URLSearchParams({
      code,
      client_id: getRequiredEnv("GOOGLE_CLIENT_ID"),
      client_secret: getRequiredEnv("GOOGLE_CLIENT_SECRET"),
      redirect_uri: getRequiredEnv("GOOGLE_CALLBACK_URL"),
      grant_type: "authorization_code",
    });

    tokens = await fetchJson("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: {
        "content-type": FORM_CONTENT_TYPE,
      },
      body: tokenParams,
    });
  } catch (error) {
    console.error("Google Token Error:", error);
    if (error instanceof ConfigError) {
      return jsonResponse(500, {
        errorCode: "OAUTH_CONFIG_ERROR",
        message: "OAuth Lambda 환경변수가 누락되었습니다.",
        detail: getSafeErrorDetail(error),
      });
    }

    return jsonResponse(401, {
      errorCode: "G002",
      message: "Google 인증에 실패했습니다.",
      detail: getSafeErrorDetail(error),
    });
  }

  if (!tokens.access_token) {
    return jsonResponse(401, {
      errorCode: "G002",
      message: "Google 인증에 실패했습니다.",
      detail: { message: "Google access token is missing" },
    });
  }

  let data;
  try {
    data = await fetchJson("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
      },
    });
  } catch (error) {
    console.error("Google UserInfo Error:", error);
    return jsonResponse(401, {
      errorCode: "G001",
      message: "Google 사용자 정보를 가져올 수 없습니다.",
      detail: getSafeErrorDetail(error),
    });
  }

  if (!data.email || !data.id) {
    return jsonResponse(401, {
      errorCode: "G001",
      message: "Google 사용자 정보를 가져올 수 없습니다.",
      detail: { message: "Google user info response is incomplete" },
    });
  }

  return jsonResponse(200, {
    email: data.email,
    googleUid: data.id,
    nickname: data.name || data.email.split("@")[0],
  });
}

async function getKakaoAccessToken(code) {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: getRequiredEnv("KAKAO_CLIENT_ID"),
    redirect_uri: getRequiredEnv("KAKAO_REDIRECT_URI"),
    code,
  });

  if (process.env.KAKAO_CLIENT_SECRET) {
    params.append("client_secret", process.env.KAKAO_CLIENT_SECRET);
  }

  const data = await fetchJson("https://kauth.kakao.com/oauth/token", {
    method: "POST",
    headers: {
      "content-type": FORM_CONTENT_TYPE,
    },
    body: params,
  });

  if (!data.access_token) {
    throw new Error("Kakao access token is missing");
  }

  return data.access_token;
}

async function getKakaoUserInfo(code) {
  let accessToken;
  try {
    accessToken = await getKakaoAccessToken(code);
  } catch (error) {
    console.error("Kakao Token Error:", error);
    if (error instanceof ConfigError) {
      return jsonResponse(500, {
        errorCode: "OAUTH_CONFIG_ERROR",
        message: "OAuth Lambda 환경변수가 누락되었습니다.",
        detail: getSafeErrorDetail(error),
      });
    }

    return jsonResponse(401, {
      errorCode: "K001",
      message: "카카오 토큰 발급에 실패했습니다.",
      detail: getSafeErrorDetail(error),
    });
  }

  const data = await fetchJson("https://kapi.kakao.com/v2/user/me", {
    headers: {
      authorization: `Bearer ${accessToken}`,
    },
  });

  const { id, kakao_account } = data;
  if (!kakao_account?.email || !id) {
    return jsonResponse(401, {
      errorCode: "K002",
      message: "카카오 사용자 정보를 가져올 수 없습니다.",
    });
  }

  if (!kakao_account.is_email_valid || !kakao_account.is_email_verified) {
    return jsonResponse(401, {
      errorCode: "K004",
      message: "인증되지 않은 이메일입니다. 카카오 계정에서 이메일 인증을 완료해주세요.",
    });
  }

  return jsonResponse(200, {
    email: kakao_account.email,
    kakaoUid: id.toString(),
    nickname: kakao_account.profile?.nickname || kakao_account.email.split("@")[0],
  });
}

async function unlinkKakaoUser(kakaoUid) {
  const adminKey = process.env.KAKAO_ADMIN_KEY;
  if (!adminKey) {
    return jsonResponse(200, { skipped: true });
  }

  await fetchJson("https://kapi.kakao.com/v1/user/unlink", {
    method: "POST",
    headers: {
      "content-type": FORM_CONTENT_TYPE,
      authorization: `KakaoAK ${adminKey}`,
    },
    body: new URLSearchParams({
      target_id_type: "user_id",
      target_id: kakaoUid,
    }),
  });

  return jsonResponse(200, { unlinked: true });
}

// ───────────────────────── Apple ─────────────────────────

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_KEYS_CACHE_TTL_MS = 60 * 60 * 1000;
const APPLE_CLIENT_SECRET_TTL_SEC = 5 * 60;
const APPLE_CLOCK_SKEW_SEC = 60;

let appleKeysCache = { keys: null, fetchedAt: 0 };

class AppleTokenError extends Error {
  constructor(message) {
    super(message);
    this.name = "AppleTokenError";
  }
}

function base64UrlDecode(value) {
  return Buffer.from(value, "base64url");
}

function base64UrlEncode(value) {
  return Buffer.from(value).toString("base64url");
}

// APPLE_CLIENT_ID는 콤마로 여러 개 지정 가능 (앱 번들 ID, Services ID 등)
// 첫 번째 값이 토큰 교환/폐기 시 client_id로 사용된다.
function getAppleClientIds() {
  return getRequiredEnv("APPLE_CLIENT_ID")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

async function getApplePublicKeys(forceRefresh = false) {
  const isFresh =
    appleKeysCache.keys &&
    Date.now() - appleKeysCache.fetchedAt < APPLE_KEYS_CACHE_TTL_MS;
  if (isFresh && !forceRefresh) {
    return appleKeysCache.keys;
  }

  const data = await fetchJson(`${APPLE_ISSUER}/auth/keys`, {});
  if (!Array.isArray(data.keys)) {
    throw new Error("Apple public keys response is invalid");
  }

  appleKeysCache = { keys: data.keys, fetchedAt: Date.now() };
  return data.keys;
}

async function verifyAppleIdentityToken(identityToken) {
  const parts = identityToken.split(".");
  if (parts.length !== 3) {
    throw new AppleTokenError("identity token is malformed");
  }

  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(parts[0]).toString("utf-8"));
    payload = JSON.parse(base64UrlDecode(parts[1]).toString("utf-8"));
  } catch {
    throw new AppleTokenError("identity token is malformed");
  }

  if (header.alg !== "RS256" || !header.kid) {
    throw new AppleTokenError("unsupported identity token header");
  }

  // Apple이 키를 교체했을 수 있으므로 kid가 없으면 한 번 새로 받아온다.
  let keys = await getApplePublicKeys();
  let jwk = keys.find((key) => key.kid === header.kid);
  if (!jwk) {
    keys = await getApplePublicKeys(true);
    jwk = keys.find((key) => key.kid === header.kid);
  }
  if (!jwk) {
    throw new AppleTokenError("matching Apple public key not found");
  }

  const isValidSignature = cryptoVerify(
    "RSA-SHA256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    createPublicKey({ key: jwk, format: "jwk" }),
    base64UrlDecode(parts[2]),
  );
  if (!isValidSignature) {
    throw new AppleTokenError("invalid identity token signature");
  }

  if (payload.iss !== APPLE_ISSUER) {
    throw new AppleTokenError("invalid identity token issuer");
  }

  if (!getAppleClientIds().includes(payload.aud)) {
    throw new AppleTokenError("invalid identity token audience");
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp + APPLE_CLOCK_SKEW_SEC < now) {
    throw new AppleTokenError("identity token is expired");
  }

  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new AppleTokenError("identity token subject is missing");
  }

  return payload;
}

function createAppleClientSecret() {
  const teamId = getRequiredEnv("APPLE_TEAM_ID");
  const keyId = getRequiredEnv("APPLE_KEY_ID");
  const privateKey = createPrivateKey(
    getRequiredEnv("APPLE_PRIVATE_KEY").replace(/\\n/g, "\n"),
  );
  const [clientId] = getAppleClientIds();
  const now = Math.floor(Date.now() / 1000);

  const signingInput = [
    base64UrlEncode(JSON.stringify({ alg: "ES256", kid: keyId })),
    base64UrlEncode(
      JSON.stringify({
        iss: teamId,
        iat: now,
        exp: now + APPLE_CLIENT_SECRET_TTL_SEC,
        aud: APPLE_ISSUER,
        sub: clientId,
      }),
    ),
  ].join(".");

  const signature = cryptoSign("sha256", Buffer.from(signingInput), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function appleConfigErrorResponse(error) {
  return jsonResponse(500, {
    errorCode: "OAUTH_CONFIG_ERROR",
    message: "OAuth Lambda 환경변수가 누락되었습니다.",
    detail: getSafeErrorDetail(error),
  });
}

async function getAppleUserInfo(identityToken) {
  let payload;
  try {
    payload = await verifyAppleIdentityToken(identityToken);
  } catch (error) {
    console.error("Apple Identity Token Error:", error);
    if (error instanceof ConfigError) {
      return appleConfigErrorResponse(error);
    }

    return jsonResponse(401, {
      errorCode: "AP001",
      message: "Apple 인증에 실패했습니다.",
      detail: getSafeErrorDetail(error),
    });
  }

  return jsonResponse(200, {
    appleUid: payload.sub,
    email: typeof payload.email === "string" ? payload.email : null,
    emailVerified:
      payload.email_verified === true || payload.email_verified === "true",
    isPrivateEmail:
      payload.is_private_email === true || payload.is_private_email === "true",
  });
}

async function exchangeAppleCode(authorizationCode) {
  let data;
  try {
    const [clientId] = getAppleClientIds();
    data = await fetchJson(`${APPLE_ISSUER}/auth/token`, {
      method: "POST",
      headers: {
        "content-type": FORM_CONTENT_TYPE,
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: createAppleClientSecret(),
        code: authorizationCode,
        grant_type: "authorization_code",
      }),
    });
  } catch (error) {
    console.error("Apple Token Error:", error);
    if (error instanceof ConfigError) {
      return appleConfigErrorResponse(error);
    }

    return jsonResponse(401, {
      errorCode: "AP002",
      message: "Apple 토큰 발급에 실패했습니다.",
      detail: getSafeErrorDetail(error),
    });
  }

  if (!data.refresh_token) {
    return jsonResponse(401, {
      errorCode: "AP002",
      message: "Apple 토큰 발급에 실패했습니다.",
      detail: { message: "Apple refresh token is missing" },
    });
  }

  return jsonResponse(200, { refreshToken: data.refresh_token });
}

async function revokeAppleToken(token) {
  const [clientId] = getAppleClientIds();
  await fetchJson(`${APPLE_ISSUER}/auth/revoke`, {
    method: "POST",
    headers: {
      "content-type": FORM_CONTENT_TYPE,
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: createAppleClientSecret(),
      token,
      token_type_hint: "refresh_token",
    }),
  });

  return jsonResponse(200, { revoked: true });
}

export const handler = async (event) => {
  const input = parseEvent(event);
  const { provider, action } = input;

  try {
    if (provider === "GOOGLE" && action === "GET_USER_INFO") {
      if (typeof input.code !== "string" || !input.code) {
        return jsonResponse(400, { errorCode: "G002", message: "code is required" });
      }
      return await getGoogleUserInfo(input.code);
    }

    if (provider === "KAKAO" && action === "GET_USER_INFO") {
      if (typeof input.code !== "string" || !input.code) {
        return jsonResponse(400, { errorCode: "K003", message: "code is required" });
      }
      return await getKakaoUserInfo(input.code);
    }

    if (provider === "KAKAO" && action === "UNLINK_USER") {
      if (typeof input.kakaoUid !== "string" || !input.kakaoUid) {
        return jsonResponse(400, {
          errorCode: "K005",
          message: "kakaoUid is required",
        });
      }
      return await unlinkKakaoUser(input.kakaoUid);
    }

    if (provider === "APPLE" && action === "GET_USER_INFO") {
      if (typeof input.identityToken !== "string" || !input.identityToken) {
        return jsonResponse(400, {
          errorCode: "AP003",
          message: "identityToken is required",
        });
      }
      return await getAppleUserInfo(input.identityToken);
    }

    if (provider === "APPLE" && action === "EXCHANGE_CODE") {
      if (typeof input.authorizationCode !== "string" || !input.authorizationCode) {
        return jsonResponse(400, {
          errorCode: "AP003",
          message: "authorizationCode is required",
        });
      }
      return await exchangeAppleCode(input.authorizationCode);
    }

    if (provider === "APPLE" && action === "REVOKE_TOKEN") {
      if (typeof input.token !== "string" || !input.token) {
        return jsonResponse(400, {
          errorCode: "AP003",
          message: "token is required",
        });
      }
      return await revokeAppleToken(input.token);
    }

    return jsonResponse(400, {
      errorCode: "O001",
      message: "unsupported oauth action",
    });
  } catch (error) {
    console.error("OAuth Lambda Error:", error);
    if (error?.name === "AbortError") {
      return jsonResponse(504, {
        errorCode: "OAUTH_UPSTREAM_TIMEOUT",
        message: "OAuth 외부 API 요청 시간이 초과되었습니다.",
      });
    }

    const fallbackErrors = {
      GOOGLE: { errorCode: "G002", message: "Google 인증에 실패했습니다." },
      KAKAO: { errorCode: "K003", message: "카카오 인증에 실패했습니다." },
      APPLE: { errorCode: "AP004", message: "Apple 요청 처리에 실패했습니다." },
    };
    const fallback = fallbackErrors[provider] ?? {
      errorCode: "O002",
      message: "OAuth 요청 처리에 실패했습니다.",
    };

    if (error instanceof ConfigError) {
      return jsonResponse(500, {
        errorCode: "OAUTH_CONFIG_ERROR",
        message: "OAuth Lambda 환경변수가 누락되었습니다.",
        detail: getSafeErrorDetail(error),
      });
    }

    return jsonResponse(500, {
      ...fallback,
      detail: getSafeErrorDetail(error),
    });
  }
};
