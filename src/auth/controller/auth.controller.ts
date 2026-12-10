import {
  Body,
  Example,
  Post,
  Route,
  SuccessResponse,
  Tags,
  Request,
  Security,
  Get,
  Query,
  Delete,
  Patch,
  Middlewares,
} from "tsoa";
import { ApiResponse, success } from "../../common/response";
import {
  RegisterResponseDto,
  LoginResponseDto,
  UpdateNicknameResponseDto,
  UpdateGoalResponseDto,
  UserProfileResponseDto,
  UpdatePasswordResponseDto,
  RefreshResponseDto,
  OAuthTokenResponseDto,
  OAuthUrlResponseDto,
  AppleLoginResponseDto,
} from "../dto/response/auth.response.dto";
import { AuthService } from "../service/auth.service";
import { container } from "../../container";
import {
  RegisterRequestDto,
  SendEmailCodeRequestDto,
  LoginRequestDto,
  PasswordResetConfirmDto,
  UpdateNicknameRequestDto,
  UpdateGoalRequestDto,
  VerifyPasswordRequestDto,
  UpdatePasswordRequestDto,
  VerifyEmailCodeRequestDto,
  RefreshRequestDto,
  AppleLoginRequestDto,
  AppleConnectRequestDto,
  AppleReauthRequestDto,
} from "../dto/request/auth.request.dto";
import { Request as ExpressRequest } from "express";
import {
  BadRequestException,
  InfrastructureException,
  UnauthorizedException,
} from "../../errors/error";
import { validateBody } from "../../middleware/validation.middleware";

@Route("/auth")
@Tags("Auth")
export class AuthController {
  private readonly authService: AuthService = container.auth.service;
  /**
   * @summary 회원가입 API
   */
  @Post("/register")
  @SuccessResponse("201", "계정 생성 성공")
  @Middlewares(validateBody(RegisterRequestDto))
  @Example<RegisterResponseDto>({
    id: "1",
    createdAt: "2026-01-12T10:30:00.000Z",
  })
  public async register(
    @Body() body: RegisterRequestDto,
  ): Promise<ApiResponse<RegisterResponseDto>> {
    return success(await this.authService.createUser(body));
  }
  /**
   * @summary 이메일 인증 코드 전송 API
   */
  @Post("email/send-code")
  @SuccessResponse("200", "이메일 인증 코드 전송 성공")
  @Middlewares(validateBody(SendEmailCodeRequestDto))
  public async sendEmailVerificationCode(
    @Body() body: SendEmailCodeRequestDto,
  ): Promise<ApiResponse<null>> {
    await this.authService.sendEmailVerificationCode(body.email, body.type);
    return success(null);
  }
  /**
   * @summary 이메일 인증 코드 검증 API
   */
  @Post("email/verify-code")
  @SuccessResponse("200", "이메일 인증 코드 검증 성공")
  @Middlewares(validateBody(VerifyEmailCodeRequestDto))
  public async verifyEmailVerificationCode(
    @Body() body: VerifyEmailCodeRequestDto,
  ): Promise<ApiResponse<null>> {
    await this.authService.verifyEmailVerificationCode(
      body.email,
      body.code,
      body.type,
    );
    return success(null);
  }
  /**
   * @summary 로그인 API
   */
  @Post("/login")
  @SuccessResponse("200", "로그인 성공")
  @Middlewares(validateBody(LoginRequestDto))
  public async login(
    @Body() body: LoginRequestDto,
  ): Promise<ApiResponse<LoginResponseDto>> {
    const { data } = await this.authService.authUser(body);
    return success(data);
  }

  /**
   * @summary 토큰 리프레시 API
   */
  @Post("/refresh")
  @SuccessResponse("200", "토큰 리프레시 성공")
  @Middlewares(validateBody(RefreshRequestDto))
  public async refresh(
    @Body() body: RefreshRequestDto,
  ): Promise<ApiResponse<RefreshResponseDto>> {
    const { accessToken } =
      await this.authService.refreshAccessToken(body.refreshToken);
    return success(new RefreshResponseDto(accessToken));
  }
  /**
   * @summary 비밀번호 재설정 API
   */
  @Post("/account-recovery/password")
  @SuccessResponse("200", "비밀번호 재설정 성공")
  @Middlewares(validateBody(PasswordResetConfirmDto))
  public async resetPassword(
    @Body() body: PasswordResetConfirmDto,
  ): Promise<ApiResponse<null>> {
    await this.authService.resetPassword(body.email, body.newPassword);
    return success(null);
  }
  /**
   * @summary Google 로그인 API
   */
  @Get("/google/login")
  @SuccessResponse("302", "Google 로그인 페이지로 리다이렉트")
  public async initiateGoogleLogin(
    @Request() req: ExpressRequest,
  ): Promise<void> {
    const authUrl = await this.authService.getGoogleAuthUrl();
    req.res!.redirect(authUrl);
  }
  /**
   * @summary 구글 OAuth 콜백
   */
  @Get("/oauth/google/callback")
  @SuccessResponse("302", "로그인 성공")
  public async googleCallback(
    @Query() code: string,
    @Query() state: string,
    @Request() req: ExpressRequest,
  ): Promise<void> {
    return this.handleOAuthCallback({
      code,
      state,
      req,
      reauthHandler: this.authService.handleGoogleReauth.bind(this.authService),
      loginHandler: this.authService.handleGoogleCallback.bind(
        this.authService,
      ),
      connectHandler: this.authService.handleGoogleConnect.bind(
        this.authService,
      ), // 추가
      provider: "google",
    });
  }

  /**
   * @summary 카카오 로그인 API
   */
  @Get("/kakao/login")
  @SuccessResponse("302", "카카오 로그인 페이지로 리다이렉트")
  public async initiateKakaoLogin(
    @Request() req: ExpressRequest,
  ): Promise<void> {
    const authUrl = await this.authService.getKakaoAuthUrl();
    req.res!.redirect(authUrl);
  }

  /**
   * @summary 카카오 OAuth 콜백
   */
  @Get("/oauth/kakao/callback")
  @SuccessResponse("302", "로그인 성공")
  public async kakaoCallback(
    @Query() code: string,
    @Query() state: string,
    @Request() req: ExpressRequest,
  ): Promise<void> {
    return this.handleOAuthCallback({
      code,
      state,
      req,
      reauthHandler: this.authService.handleKakaoReauth.bind(this.authService),
      loginHandler: this.authService.handleKakaoCallback.bind(this.authService),
      connectHandler: this.authService.handleKakaoConnect.bind(
        this.authService,
      ), // 추가
      provider: "kakao",
    });
  }

  /**
   * @summary Apple 로그인 API (iOS 네이티브)
   * @description 앱에서 Sign in with Apple로 받은 identityToken(필수)과 authorizationCode(권장)를 전달합니다.
   * authorizationCode는 회원 탈퇴 시 Apple 토큰 폐기에 사용되므로 함께 보내주세요.
   * Apple은 최초 로그인 때만 이름을 내려주므로, 그때 받은 이름을 nickname으로 보내면 닉네임으로 사용합니다.
   * 응답의 isNewUser가 true이면 목표 설정 화면으로 이동하면 됩니다.
   */
  @Post("/apple/login")
  @SuccessResponse("200", "Apple 로그인 성공")
  @Middlewares(validateBody(AppleLoginRequestDto))
  @Example<AppleLoginResponseDto>({
    accessToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    refreshToken: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    isNewUser: true,
  })
  public async appleLogin(
    @Body() body: AppleLoginRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<AppleLoginResponseDto>> {
    req.res!.setHeader("Cache-Control", "no-store");
    const { tokens, isNewUser } = await this.authService.handleAppleLogin(body);
    return success(new AppleLoginResponseDto(tokens, isNewUser));
  }

  /**
   * @summary Apple 재인증 API (회원 탈퇴용)
   * @description 앱에서 Sign in with Apple을 다시 실행해 받은 identityToken을 전달합니다.
   * 성공 후 5분 안에 DELETE /auth/account를 호출하면 탈퇴가 진행됩니다.
   */
  @Post("/apple/reauth")
  @Security("jwt")
  @SuccessResponse("200", "Apple 재인증 성공")
  @Middlewares(validateBody(AppleReauthRequestDto))
  public async reauthAppleForDelete(
    @Body() body: AppleReauthRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<null>> {
    const user = req.user;
    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }
    await this.authService.handleAppleReauth(
      BigInt(user.id),
      body.identityToken,
    );
    return success(null);
  }

  /**
   * @summary Apple 계정 연동 API
   * @description 앱에서 Sign in with Apple로 받은 identityToken과 authorizationCode를 전달합니다.
   */
  @Post("/connect/apple")
  @Security("jwt")
  @SuccessResponse("200", "Apple 계정 연동 성공")
  @Middlewares(validateBody(AppleConnectRequestDto))
  public async connectAppleAccount(
    @Body() body: AppleConnectRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<null>> {
    const user = req.user;
    if (!user?.id)
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    await this.authService.handleAppleConnect(BigInt(user.id), body);
    return success(null);
  }

  /**
   * @summary 로그아웃 API
   */
  @Post("/logout")
  @Security("jwt")
  @SuccessResponse("200", "로그아웃 성공")
  public async logout(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<null>> {
    const user = req.user;
    if (!user?.id || !user?.sid) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }
    await this.authService.logout(BigInt(user.id), user.sid);
    return success(null);
  }
  /**
   * @summary 계정 삭제 API
   */
  @Delete("/account")
  @Security("jwt")
  @SuccessResponse("200", "회원 탈퇴 성공")
  public async deleteAccount(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<null>> {
    const user = req.user!;
    if (!user?.id || !user?.sid) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }
    await this.authService.deleteAccount(BigInt(user.id), user.sid);
    return success(null);
  }
  /**
   * @summary 닉네임 수정 API
   */
  @Patch("/profile/nickname")
  @Security("jwt")
  @SuccessResponse("200", "닉네임 수정 성공")
  @Middlewares(validateBody(UpdateNicknameRequestDto))
  public async updateNickname(
    @Body() body: UpdateNicknameRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<UpdateNicknameResponseDto>> {
    const user = req.user;

    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const result = await this.authService.updateNickname(
      BigInt(user.id),
      body.newNickname,
    );

    return success(result);
  }
  /**
   * @summary 목표 수정 API
   */
  @Patch("/profile/goal")
  @Security("jwt")
  @SuccessResponse("200", "목표 수정 성공")
  @Middlewares(validateBody(UpdateGoalRequestDto))
  public async updateGoal(
    @Body() body: UpdateGoalRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<UpdateGoalResponseDto>> {
    const user = req.user;

    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const result = await this.authService.updateGoal(
      BigInt(user.id),
      body.newGoal,
    );

    return success(result);
  }
  /**
   * @summary 닉네임 중복 확인 API
   */
  @Get("/nickname/duplicate")
  @SuccessResponse("200", "닉네임 중복 확인 완료")
  public async checkNicknameDuplicate(
    @Query() nickname: string,
    @Request() req: ExpressRequest, // 인증 선택적
  ): Promise<ApiResponse<{ isAvailable: boolean }>> {
    if (!nickname) {
      throw new BadRequestException("V001", "닉네임을 입력해주세요.");
    }
    const excludeUserId = req.user ? BigInt(req.user!.id) : undefined;

    const isAvailable = await this.authService.checkNicknameDuplicate(
      nickname,
      excludeUserId,
    );

    return success({ isAvailable });
  }
  /**
   * @summary 유저 정보 조회 API
   */
  @Get("/me")
  @Security("jwt")
  @SuccessResponse("200", "내 정보 조회 완료")
  public async getMyProfile(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<UserProfileResponseDto>> {
    const user = req.user;
    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const result = await this.authService.getMyProfile(BigInt(user.id));

    return success(result);
  }
  /**
   * @summary 비밀번호 확인 API
   */
  @Post("/verify-password")
  @Security("jwt")
  @SuccessResponse("200", "비밀번호 확인 완료")
  @Middlewares(validateBody(VerifyPasswordRequestDto))
  public async verifyPassword(
    @Body() body: VerifyPasswordRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<{ isValid: boolean }>> {
    const user = req.user;

    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const isValid = await this.authService.verifyPassword(
      BigInt(user.id),
      body.password,
      body.type,
    );

    return success({ isValid });
  }

  /**
   * @summary 비밀번호 설정/변경 API
   * @description 소셜 로그인 사용자의 비밀번호 설정과 기존 사용자의 비밀번호 변경을 모두 처리합니다.
   * 일반 사용자는 먼저 /verify-password API로 현재 비밀번호를 확인해야 합니다.
   */
  @Patch("/password")
  @Security("jwt")
  @SuccessResponse("200", "비밀번호 설정/변경 성공")
  @Middlewares(validateBody(UpdatePasswordRequestDto))
  public async updatePassword(
    @Body() body: UpdatePasswordRequestDto,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<UpdatePasswordResponseDto>> {
    const user = req.user;

    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const result = await this.authService.updatePassword(
      BigInt(user.id),
      body.newPassword,
    );

    return success(result);
  }
  /**
   * @summary 구글 재인증 URL 발급 (회원 탈퇴용)
   * @description 앱은 Bearer 토큰으로 이 API를 호출해 URL을 받은 뒤, 해당 URL을 브라우저로 엽니다.
   * (브라우저 이동에는 Authorization 헤더를 실을 수 없으므로 리다이렉트 대신 URL을 반환)
   */
  //추후 확장 시 query로 purpose 받아서 용도에 따라 다르게 처리 가능
  @Get("/google/reauth")
  @Security("jwt")
  @SuccessResponse("200", "구글 재인증 URL 발급 성공")
  public async reauthGoogleForDelete(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<OAuthUrlResponseDto>> {
    const user = req.user;

    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const authUrl = await this.authService.getGoogleReauthUrl(BigInt(user.id));
    return success(new OAuthUrlResponseDto(authUrl));
  }

  /**
   * @summary 카카오 재인증 URL 발급 (회원 탈퇴용)
   * @description 앱은 Bearer 토큰으로 이 API를 호출해 URL을 받은 뒤, 해당 URL을 브라우저로 엽니다.
   */
  @Get("/kakao/reauth")
  @Security("jwt")
  @SuccessResponse("200", "카카오 재인증 URL 발급 성공")
  public async reauthKakaoForDelete(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<OAuthUrlResponseDto>> {
    const user = req.user;

    if (!user?.id) {
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    }

    const authUrl = await this.authService.getKakaoReauthUrl(BigInt(user.id));
    return success(new OAuthUrlResponseDto(authUrl));
  }

  private async handleOAuthCallback(
    params: OAuthCallbackParams,
  ): Promise<void> {
    const {
      code,
      state,
      req,
      reauthHandler,
      loginHandler,
      connectHandler,
      provider,
    } = params;

    const appScheme = process.env.APP_SCHEME || "donakawa";
    const appRedirectUrl = `${appScheme}://`;

    try {
      // 계정 연동 처리 추가
      if (state.startsWith("connect_")) {
        try {
          const connectResult = await connectHandler(state, code);
          if (connectResult) {
            req.res!.redirect(
              `${appRedirectUrl}mypage/setting?connect=success&provider=${provider}`,
            );
            return;
          }
          // connect 플로우에서 false 반환 시에도 실패 리다이렉트
          req.res!.redirect(
            `${appRedirectUrl}mypage/setting?connect=failed&error=unknown`,
          );
          return;
        } catch (connectError: any) {
          console.error("Connect error:", connectError);
          if (connectError instanceof InfrastructureException) {
            req.res!.redirect(
              `${appRedirectUrl}mypage/setting?system_error=true`,
            );
            return;
          }
          const errorCode = connectError.errorCode || "unknown";
          req.res!.redirect(
            `${appRedirectUrl}mypage/setting?connect=failed&error=${errorCode}`,
          );
          return;
        }
      }
      // 재인증 처리
      try {
        const reauthResult = await reauthHandler(state, code);

        if (reauthResult) {
          req.res!.redirect(
            `${appRedirectUrl}mypage/setting/withdrawal?reauth=success`,
          );
          return;
        }
      } catch (reauthError: any) {
        console.error("Reauth error:", reauthError);

        // 인스턴스 체크로 개선
        if (reauthError instanceof InfrastructureException) {
          req.res!.redirect(
            `${appRedirectUrl}mypage/setting/withdrawal?system_error=true`,
          );
          return;
        }

        req.res!.redirect(
          `${appRedirectUrl}mypage/setting/withdrawal?reauth=failed`,
        );
        return;
      }

      // 일반 로그인 플로우
      const { tokens, isNewUser } = await loginHandler(code, state);
      const tokenCode = await this.authService.issueOAuthTokenCode(tokens);

      if (isNewUser) {
        req.res!.redirect(`${appRedirectUrl}social/goal?code=${tokenCode}`);
      } else {
        req.res!.redirect(`${appRedirectUrl}auth/callback?code=${tokenCode}`);
      }
    } catch (error) {
      console.error(`${provider} Login Error:`, error);
      req.res!.redirect(
        `${appRedirectUrl}auth/callback?success=false&error=${provider}_login_failed`,
      );
    }
  }
  /**
   * @summary OAuth 토큰 교환 API
   */
  @Get("/oauth/token")
  @SuccessResponse("200", "토큰 교환 성공")
  public async exchangeOAuthToken(
    @Query() code: string,
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<OAuthTokenResponseDto>> {
    req.res!.setHeader("Cache-Control", "no-store");
    const tokens = await this.authService.exchangeOAuthTokenCode(code);
    return success(new OAuthTokenResponseDto(tokens));
  }

  /**
   * @summary 구글 계정 연동 URL 발급
   * @description 앱은 Bearer 토큰으로 이 API를 호출해 URL을 받은 뒤, 해당 URL을 브라우저로 엽니다.
   */
  @Get("/connect/google")
  @Security("jwt")
  @SuccessResponse("200", "구글 연동 URL 발급 성공")
  public async connectGoogleAccount(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<OAuthUrlResponseDto>> {
    const user = req.user;
    if (!user?.id)
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    const authUrl = await this.authService.getGoogleConnectUrl(BigInt(user.id));
    return success(new OAuthUrlResponseDto(authUrl));
  }
  /**
   * @summary 카카오 계정 연동 URL 발급
   * @description 앱은 Bearer 토큰으로 이 API를 호출해 URL을 받은 뒤, 해당 URL을 브라우저로 엽니다.
   */
  @Get("/connect/kakao")
  @Security("jwt")
  @SuccessResponse("200", "카카오 연동 URL 발급 성공")
  public async connectKakaoAccount(
    @Request() req: ExpressRequest,
  ): Promise<ApiResponse<OAuthUrlResponseDto>> {
    const user = req.user;
    if (!user?.id)
      throw new UnauthorizedException("A004", "인증 정보가 없습니다.");
    const authUrl = await this.authService.getKakaoConnectUrl(BigInt(user.id));
    return success(new OAuthUrlResponseDto(authUrl));
  }
}
interface OAuthCallbackParams {
  code: string;
  state: string;
  req: ExpressRequest;
  reauthHandler: (state: string, code: string) => Promise<boolean>;
  loginHandler: (
    code: string,
    state: string,
  ) => Promise<{ tokens: any; isNewUser: boolean }>;
  connectHandler: (state: string, code: string) => Promise<boolean>; // 추가
  provider: "google" | "kakao";
}
