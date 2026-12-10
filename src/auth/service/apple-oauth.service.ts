import { OAuthLambdaClient } from "../infra/oauth-lambda.client";

/**
 * Sign in with Apple (iOS 네이티브 방식)
 * - 앱이 ASAuthorizationAppleIDProvider로 받은 identityToken / authorizationCode를 서버로 전달한다.
 * - identityToken 검증, code 교환, 토큰 폐기는 모두 OAuth Lambda에서 처리한다.
 *   (Apple 키(.p8)와 Team ID / Key ID는 Lambda 환경변수에 둔다)
 */
export class AppleOAuthService {
  private readonly oauthLambdaClient = new OAuthLambdaClient();

  // identityToken 검증 후 사용자 정보(sub, email) 반환
  async getUserInfo(identityToken: string) {
    return this.oauthLambdaClient.getAppleUserInfo(identityToken);
  }

  // authorizationCode를 Apple refresh token으로 교환 (실패해도 로그인은 진행)
  async exchangeRefreshToken(
    authorizationCode: string,
  ): Promise<string | null> {
    try {
      const { refreshToken } =
        await this.oauthLambdaClient.exchangeAppleCode(authorizationCode);
      return refreshToken;
    } catch (error) {
      console.error("Apple authorization code 교환 실패:", error);
      return null;
    }
  }

  // Apple 토큰 폐기 (회원 탈퇴 시 호출)
  async revokeToken(refreshToken: string): Promise<void> {
    try {
      await this.oauthLambdaClient.revokeAppleToken(refreshToken);
    } catch (error) {
      // 폐기 실패가 탈퇴 자체를 막지 않도록 로그만 남김
      console.error("Apple 토큰 폐기 실패:", error);
    }
  }
}
