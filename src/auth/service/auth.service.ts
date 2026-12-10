import { OauthProvider, PrismaClient } from "@prisma/client";
import { GoogleOAuthService } from "./google-oauth.service";
import {
  BadRequestException,
  ConflictException,
  InfrastructureException,
  NotFoundException,
  UnauthorizedException,
} from "../../errors/error";
import { redis } from "../../infra/redis.client";
import { CreateUserCommand } from "../command/create-user.command";
import { RegisterRequestDto } from "../dto/request/auth.request.dto";
import {
  RegisterResponseDto,
  UpdateGoalResponseDto,
  UpdateNicknameResponseDto,
  UpdatePasswordResponseDto,
  UserProfileResponseDto,
} from "../dto/response/auth.response.dto";
import { AuthRepository } from "../repository/auth.repository";
import { compareHash, hashingString } from "../util/encrypt.util";
import { PasswordUtil } from "../util/password.util";
import jwt from "jsonwebtoken";
import { v4 as uuid } from "uuid";
import { Lambda } from "aws-sdk";
import { EmailVerifyTypeEnum } from "../enums/send-email.enum";
import { LoginRequestDto } from "../dto/request/auth.request.dto";
import { LoginResult } from "../../types/login-result.type";
import { LoginResponseDto } from "../dto/response/auth.response.dto";
import { User } from "@prisma/client";
import { randomBytes, randomInt } from "node:crypto";
import { VerifyPasswordTypeEnum } from "../enums/verify-password.enum";
import { KakaoOAuthService } from "./kakao-oauth.service";
import { AppleOAuthService } from "./apple-oauth.service";
import { RedisKeys, RedisTTL } from "../constants/redis-keys.constant";
import { Limits } from "../constants/limits.constant";

const emailSendLambda = new Lambda({
  region: process.env.AWS_REGION ?? "ap-northeast-2",
  useDualstackEndpoint: true,
  ...(process.env.AWS_LAMBDA_ACCESS_KEY && process.env.AWS_LAMBDA_SECRET_KEY
    ? {
        credentials: {
          accessKeyId: process.env.AWS_LAMBDA_ACCESS_KEY,
          secretAccessKey: process.env.AWS_LAMBDA_SECRET_KEY,
        },
      }
    : {}),
});

const EMAIL_SEND_LAMBDA_NAME =
  process.env.EMAIL_SEND_LAMBDA_NAME ?? "donakawa-email-send-lambda";

type EmailSendLambdaResponse = {
  statusCode?: number;
  body?: string;
};

export class AuthService {
  private readonly ACCESS_TOKEN_EXPIRES_IN = "15m";

  constructor(
    private authRepository: AuthRepository,
    private googleOAuthService: GoogleOAuthService,
    private kakaoOAuthService: KakaoOAuthService,
    private appleOAuthService: AppleOAuthService,
    private prisma: PrismaClient,
  ) {}

  // JWT 토큰 생성
  private createJwtTokens(user: User): {
    accessToken: string;
    refreshToken: string;
    sid: string;
  } {
    const payload = {
      id: user.id.toString(),
      email: user.email,
      nickname: user.nickname,
      sid: uuid(),
    };

    const accessToken = jwt.sign(
      payload,
      process.env.ACCESS_TOKEN_SECRET_KEY!,
      { expiresIn: this.ACCESS_TOKEN_EXPIRES_IN },
    );

    const refreshToken = jwt.sign(
      payload,
      process.env.REFRESH_TOKEN_SECRET_KEY!,
      { expiresIn: "7d" },
    );

    return { accessToken, refreshToken, sid: payload.sid };
  }

  // 세션 저장
  private async saveSession(
    userId: bigint,
    sid: string,
    refreshToken: string,
  ): Promise<void> {
    // 기존 세션 정리 (한 번에 하나의 세션만 유지)
    await this.clearUserSession(userId);

    // 새 세션 저장
    const hashedRefreshToken = await hashingString(refreshToken);

    await redis
      .multi()
      .set(RedisKeys.userSid(userId), sid, { EX: RedisTTL.USER_SESSION })
      .set(RedisKeys.refreshToken(sid), hashedRefreshToken, {
        EX: RedisTTL.USER_SESSION,
      })
      .exec();
  }

  // 사용자의 모든 세션 정리 (userId만으로 삭제)
  private async clearUserSession(userId: bigint): Promise<void> {
    const sid = await redis.get(RedisKeys.userSid(userId));
    if (sid) {
      await redis.del(RedisKeys.refreshToken(sid));
      await redis.del(RedisKeys.userSid(userId));
    }
  }

  // 로그인 결과 생성
  private async generateLoginResult(user: User): Promise<LoginResult> {
    const { accessToken, refreshToken, sid } = this.createJwtTokens(user);
    await this.saveSession(user.id, sid, refreshToken);

    await this.authRepository.resetLoginGreetingShown(user.id);

    return {
      data: new LoginResponseDto(user, { accessToken, refreshToken }),
      tokens: { accessToken, refreshToken },
    };
  }

  // 일반 로그인
  async authUser(body: LoginRequestDto): Promise<LoginResult> {
    const user = await this.authRepository.findUserByEmail(body.email);
    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정 입니다.");
    }
    if (PasswordUtil.isSocialUser(user.password)) {
      throw new UnauthorizedException(
        "U003",
        "비밀번호로 로그인할 수 없는 계정입니다. 소셜 로그인을 이용하거나 비밀번호를 설정해주세요.",
      );
    }
    if (!(await compareHash(body.password, user.password!))) {
      throw new UnauthorizedException("U002", "잘못된 패스워드 입니다.");
    }

    return await this.generateLoginResult(user);
  }

  // Google Auth URL 가져오기 (state 생성 및 저장)
  async getGoogleAuthUrl(): Promise<string> {
    // 랜덤 state 생성 (32바이트 = 64자 hex)
    const randomId = randomBytes(32).toString("hex");
    const state = `login_${randomId}`; // 일반 로그인 표시

    // Redis에 5분간 저장
    const stateKey = RedisKeys.oauthState(state);
    await redis.set(stateKey, "valid", { EX: RedisTTL.OAUTH_STATE });

    return this.googleOAuthService.getAuthUrl(state);
  }
  // 카카오 Auth URL 가져오기
  async getKakaoAuthUrl(): Promise<string> {
    const state = randomBytes(32).toString("hex");
    const stateKey = RedisKeys.oauthState(state);
    await redis.set(stateKey, "valid", { EX: RedisTTL.OAUTH_STATE });
    return this.kakaoOAuthService.getAuthUrl(state);
  }

  // 공통 OAuth 콜백 처리 로직
  private async handleOAuthCallback(
    provider: OauthProvider,
    userInfo: { email: string; uid: string; nickname: string },
  ): Promise<{
    tokens: { accessToken: string; refreshToken: string };
    isNewUser: boolean;
    userId: bigint;
  }> {
    let user = await this.authRepository.findUserBySocialProvider(
      provider,
      userInfo.uid,
    );

    let isNewUser = false;

    if (!user) {
      user = await this.authRepository.findUserByEmail(userInfo.email);

      if (user) {
        await this.authRepository.createOauth(user.id, provider, userInfo.uid);
      } else {
        isNewUser = true;
        const nickname = await this.generateUniqueNickname(userInfo.nickname);

        const command = new CreateUserCommand({
          email: userInfo.email,
          password: null,
          nickname,
          goal: null,
        });

        user = await this.prisma.$transaction(async (tx) => {
          const newUser = await this.authRepository.saveUser(command, tx);
          await this.authRepository.createOauth(
            newUser.id,
            provider,
            userInfo.uid,
            tx,
          );
          return newUser;
        });
      }
    }

    const { accessToken, refreshToken, sid } = this.createJwtTokens(user);
    await this.saveSession(user.id, sid, refreshToken);

    await this.authRepository.resetLoginGreetingShown(user.id);

    return { tokens: { accessToken, refreshToken }, isNewUser, userId: user.id };
  }
  async getGoogleConnectUrl(userId: bigint): Promise<string> {
    return this.getConnectUrl(OauthProvider.GOOGLE, userId);
  }

  async getKakaoConnectUrl(userId: bigint): Promise<string> {
    return this.getConnectUrl(OauthProvider.KAKAO, userId);
  }

  private async getConnectUrl(
    provider: OauthProvider,
    userId: bigint,
  ): Promise<string> {
    const randomId = randomBytes(32).toString("hex");
    const state = `connect_${randomId}`;
    const stateKey = RedisKeys.oauthConnectState(state);
    await redis.set(stateKey, userId.toString(), { EX: RedisTTL.OAUTH_STATE });

    if (provider === OauthProvider.GOOGLE) {
      return this.googleOAuthService.getAuthUrl(state);
    } else if (provider === OauthProvider.KAKAO) {
      return this.kakaoOAuthService.getAuthUrl(state);
    }
    throw new Error(`Unsupported OAuth provider: ${provider}`);
  }

  async handleGoogleConnect(state: string, code: string): Promise<boolean> {
    return this.handleOAuthConnect(OauthProvider.GOOGLE, state, code);
  }

  async handleKakaoConnect(state: string, code: string): Promise<boolean> {
    return this.handleOAuthConnect(OauthProvider.KAKAO, state, code);
  }

  private async handleOAuthConnect(
    provider: OauthProvider,
    state: string,
    code: string,
  ): Promise<boolean> {
    if (!state.startsWith("connect_")) return false;

    const connectKey = RedisKeys.oauthConnectState(state);
    const userId = await redis.get(connectKey);
    if (!userId)
      throw new UnauthorizedException("A018", "연동 세션이 만료되었습니다.");

    const user = await this.authRepository.findUserById(BigInt(userId));
    if (!user)
      throw new NotFoundException("U001", "사용자를 찾을 수 없습니다.");

    let oauthEmail: string, oauthUid: string;
    if (provider === OauthProvider.GOOGLE) {
      const info = await this.googleOAuthService.getUserInfo(code);
      oauthEmail = info.email;
      oauthUid = info.googleUid;
    } else {
      const info = await this.kakaoOAuthService.getUserInfo(code);
      oauthEmail = info.email;
      oauthUid = info.kakaoUid;
    }

    if (user.email !== oauthEmail) {
      throw new UnauthorizedException(
        "A019",
        "계정의 이메일과 소셜 계정의 이메일이 일치하지 않습니다.",
      );
    }
    await this.linkOauthToUser(BigInt(userId), provider, oauthUid);
    await redis.del(connectKey);
    return true;
  }

  // 소셜 계정 연동 공통 검증 + 저장
  private async linkOauthToUser(
    userId: bigint,
    provider: OauthProvider,
    oauthUid: string,
  ): Promise<void> {
    // 해당 소셜 계정이 다른 사용자에게 이미 연동되어 있는지 확인
    const existingUserWithOauth =
      await this.authRepository.findUserBySocialProvider(provider, oauthUid);
    if (existingUserWithOauth) {
      throw new ConflictException(
        "U014",
        "해당 소셜 계정은 이미 다른 계정에 연동되어 있습니다.",
      );
    }
    const existingOauth = await this.authRepository.findOauthByUserId(
      userId,
      provider,
    );
    if (existingOauth)
      throw new ConflictException("U013", "이미 연동된 소셜 계정입니다.");

    await this.authRepository.createOauth(userId, provider, oauthUid);
  }
  // 유니크 닉네임 생성 헬퍼 메서드
  private async generateUniqueNickname(rawNickname: string): Promise<string> {
    const trimmed = rawNickname.trim().slice(0, 10);

    if (trimmed && (await this.checkNicknameDuplicate(trimmed))) {
      return trimmed;
    }

    // UUID 기반 닉네임 생성
    const nickname = uuid().replace(/-/g, "").slice(0, 10);

    if (!(await this.checkNicknameDuplicate(nickname))) {
      throw new ConflictException("U011", "닉네임 생성에 실패했습니다.");
    }

    return nickname;
  }

  async handleGoogleCallback(code: string, state: string) {
    await this.verifyOAuthState(state);
    const googleUserInfo = await this.googleOAuthService.getUserInfo(code);

    return this.handleOAuthCallback(OauthProvider.GOOGLE, {
      email: googleUserInfo.email,
      uid: googleUserInfo.googleUid,
      nickname: googleUserInfo.nickname,
    });
  }

  async handleKakaoCallback(code: string, state: string) {
    await this.verifyOAuthState(state);
    const kakaoUserInfo = await this.kakaoOAuthService.getUserInfo(code);

    return this.handleOAuthCallback(OauthProvider.KAKAO, {
      email: kakaoUserInfo.email,
      uid: kakaoUserInfo.kakaoUid,
      nickname: kakaoUserInfo.nickname,
    });
  }

  // Apple 로그인 (iOS 네이티브: 앱이 받은 identityToken으로 로그인)
  async handleAppleLogin(params: {
    identityToken: string;
    authorizationCode?: string;
    nickname?: string;
  }): Promise<{
    tokens: { accessToken: string; refreshToken: string };
    isNewUser: boolean;
  }> {
    const appleUserInfo = await this.appleOAuthService.getUserInfo(
      params.identityToken,
    );

    // 이미 연동된 계정이면 토큰의 이메일이 없어도 로그인 가능
    let email = appleUserInfo.email;
    if (!email) {
      const linkedUser = await this.authRepository.findUserBySocialProvider(
        OauthProvider.APPLE,
        appleUserInfo.appleUid,
      );
      if (!linkedUser) {
        throw new BadRequestException(
          "AP005",
          "Apple 계정의 이메일 정보를 받을 수 없습니다. 이메일 제공에 동의해주세요.",
        );
      }
      email = linkedUser.email;
    } else if (!appleUserInfo.emailVerified) {
      throw new UnauthorizedException(
        "AP006",
        "인증되지 않은 Apple 계정 이메일입니다.",
      );
    }

    const { tokens, isNewUser, userId } = await this.handleOAuthCallback(
      OauthProvider.APPLE,
      {
        email,
        uid: appleUserInfo.appleUid,
        nickname: params.nickname?.trim() || email.split("@")[0],
      },
    );

    await this.saveAppleRefreshToken(userId, params.authorizationCode);

    return { tokens, isNewUser };
  }

  // Apple 계정 연동 (로그인된 사용자)
  async handleAppleConnect(
    userId: bigint,
    params: { identityToken: string; authorizationCode?: string },
  ): Promise<void> {
    const user = await this.authRepository.findUserById(userId);
    if (!user)
      throw new NotFoundException("U001", "사용자를 찾을 수 없습니다.");

    const appleUserInfo = await this.appleOAuthService.getUserInfo(
      params.identityToken,
    );

    // '이메일 가리기'를 선택한 경우 privaterelay 주소가 오므로 이메일 비교를 생략한다.
    if (!appleUserInfo.isPrivateEmail && appleUserInfo.email !== user.email) {
      throw new UnauthorizedException(
        "A019",
        "계정의 이메일과 소셜 계정의 이메일이 일치하지 않습니다.",
      );
    }

    await this.linkOauthToUser(
      userId,
      OauthProvider.APPLE,
      appleUserInfo.appleUid,
    );
    await this.saveAppleRefreshToken(userId, params.authorizationCode);
  }

  // Apple 재인증 (회원 탈퇴용)
  async handleAppleReauth(
    userId: bigint,
    identityToken: string,
  ): Promise<void> {
    const appleUserInfo =
      await this.appleOAuthService.getUserInfo(identityToken);

    const existingOauth = await this.authRepository.findOauthByUserId(
      userId,
      OauthProvider.APPLE,
    );
    if (!existingOauth || existingOauth.uid !== appleUserInfo.appleUid) {
      throw new UnauthorizedException("A017", "본인 확인에 실패했습니다.");
    }

    try {
      await redis.set(RedisKeys.deleteAccountVerified(userId), "true", {
        EX: RedisTTL.DELETE_ACCOUNT_VERIFIED,
      });
    } catch (error) {
      console.error("Redis error during reauth verification save:", error);
      throw new InfrastructureException("I001", "시스템 오류가 발생했습니다.");
    }
  }

  // authorizationCode → Apple refresh token 교환 후 저장 (탈퇴 시 revoke 용)
  private async saveAppleRefreshToken(
    userId: bigint,
    authorizationCode?: string,
  ): Promise<void> {
    if (!authorizationCode) return;

    const refreshToken =
      await this.appleOAuthService.exchangeRefreshToken(authorizationCode);
    if (!refreshToken) return;

    try {
      await this.authRepository.updateOauthRefreshToken(
        userId,
        OauthProvider.APPLE,
        refreshToken,
      );
    } catch (error) {
      console.error("Apple refresh token 저장 실패:", error);
    }
  }

  // State 검증
  private async verifyOAuthState(state: string): Promise<void> {
    const stateKey = RedisKeys.oauthState(state);
    const isValid = await redis.get(stateKey);

    if (!isValid) {
      throw new UnauthorizedException("A010", "잘못된 OAuth 요청입니다.");
    }

    // 사용된 state는 즉시 삭제 (재사용 방지)
    await redis.del(stateKey);
  }

  // 토큰 갱신
  async issueOAuthTokenCode(tokens: {
    accessToken: string;
    refreshToken: string;
  }): Promise<string> {
    const code = randomBytes(32).toString("hex");
    await redis.set(RedisKeys.oauthTokenCode(code), JSON.stringify(tokens), {
      EX: RedisTTL.OAUTH_TOKEN_CODE,
    });
    return code;
  }

  async exchangeOAuthTokenCode(
    code: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const key = RedisKeys.oauthTokenCode(code);
    const value = await redis.getDel(key);
    if (!value) {
      throw new UnauthorizedException(
        "A008",
        "유효하지 않거나 만료된 코드입니다.",
      );
    }
    return JSON.parse(value);
  }

  async refreshAccessToken(
    refreshToken: string,
  ): Promise<{ accessToken: string }> {
    try {
      const decoded = jwt.verify(
        refreshToken,
        process.env.REFRESH_TOKEN_SECRET_KEY!,
      ) as any;

      const storedHash = await redis.get(RedisKeys.refreshToken(decoded.sid));
      if (!storedHash) {
        throw new UnauthorizedException("U003", "만료된 세션입니다.");
      }

      if (!(await compareHash(refreshToken, storedHash))) {
        throw new UnauthorizedException("U004", "유효하지 않은 토큰입니다.");
      }

      const payload = {
        id: decoded.id,
        email: decoded.email,
        nickname: decoded.nickname,
        sid: decoded.sid,
      };

      const accessToken = jwt.sign(
        payload,
        process.env.ACCESS_TOKEN_SECRET_KEY!,
        { expiresIn: this.ACCESS_TOKEN_EXPIRES_IN },
      );

      return { accessToken };
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        throw new UnauthorizedException(
          "U005",
          "리프레시 토큰이 만료되었습니다.",
        );
      }
      if (error instanceof jwt.JsonWebTokenError) {
        throw new UnauthorizedException("U006", "유효하지 않은 토큰입니다.");
      }
      throw error;
    }
  }

  // 로그아웃
  async logout(userId: bigint, sid: string): Promise<void> {
    await redis.del(RedisKeys.userSid(userId));
    await redis.del(RedisKeys.refreshToken(sid));
  }

  // 회원가입
  async createUser(body: RegisterRequestDto): Promise<RegisterResponseDto> {
    const isExist =
      (await this.authRepository.findUserByEmail(body.email)) !== null;

    if (isExist) {
      throw new ConflictException("U003", "이미 존재하는 계정 입니다.");
    }

    const verified = await redis.get(
      RedisKeys.emailVerified(EmailVerifyTypeEnum.REGISTER, body.email),
    );

    if (!verified) {
      throw new UnauthorizedException("A003", "이메일 인증이 필요합니다.");
    }

    const isNicknameAvailable = await this.checkNicknameDuplicate(
      body.nickname,
    );
    if (!isNicknameAvailable) {
      throw new ConflictException("U009", "이미 사용 중인 닉네임입니다.");
    }

    const command = new CreateUserCommand({
      email: body.email,
      password: await hashingString(body.password),
      nickname: body.nickname,
      goal: body.goal || null,
    });
    const user = await this.authRepository.saveUser(command);

    await redis.del(
      RedisKeys.emailVerified(EmailVerifyTypeEnum.REGISTER, body.email),
    );

    return new RegisterResponseDto(user);
  }

  // 이메일 인증 코드 생성
  private generateEmailCode(): string {
    return randomInt(100000, 1000000).toString(); // 6자리 숫자
  }

  // 이메일 인증 코드 전송
  async sendEmailVerificationCode(
    email: string,
    type: EmailVerifyTypeEnum,
  ): Promise<void> {
    const user = await this.authRepository.findUserByEmail(email);

    if (type === "REGISTER") {
      if (user) {
        throw new ConflictException("U003", "이미 존재하는 계정 입니다.");
      }
    } else if (type === "RESET_PASSWORD") {
      if (!user) {
        throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
      }
    }

    const attemptKey = RedisKeys.emailSendAttempt(type, email);
    const attempts = await redis.get(attemptKey);

    if (
      attempts &&
      parseInt(attempts) >= Limits.EMAIL_VERIFICATION_MAX_ATTEMPTS
    ) {
      throw new UnauthorizedException(
        "A010",
        `인증 요청 횟수를 초과했습니다. ${Math.floor(RedisTTL.EMAIL_SEND_ATTEMPT / 60)}분 후 다시 시도해주세요.`,
      );
    }

    const code = this.generateEmailCode();

    await redis.set(RedisKeys.emailVerifyCode(type, email), code, {
      EX: RedisTTL.EMAIL_VERIFICATION_CODE,
    });

    const newCount = await redis.incr(attemptKey);
    if (newCount === 1) {
      await redis.expire(attemptKey, RedisTTL.EMAIL_SEND_ATTEMPT);
    }

    await this.sendEmail(email, code, type);
  }

  // 이메일 인증 코드 검증
  async verifyEmailVerificationCode(
    email: string,
    code: string,
    type: EmailVerifyTypeEnum,
  ): Promise<void> {
    const savedCode = await redis.get(RedisKeys.emailVerifyCode(type, email));

    if (!savedCode || savedCode !== code) {
      throw new UnauthorizedException(
        "A002",
        "인증번호가 올바르지 않거나 만료되었습니다.",
      );
    }

    await redis.del(RedisKeys.emailVerifyCode(type, email));
    await redis.set(RedisKeys.emailVerified(type, email), "true", {
      EX: RedisTTL.EMAIL_VERIFIED,
    });
  }

  // 이메일 전송
  private async sendEmail(
    email: string,
    code: string,
    type: EmailVerifyTypeEnum,
  ): Promise<void> {
    const invokeResult = await emailSendLambda
      .invoke({
        FunctionName: EMAIL_SEND_LAMBDA_NAME,
        InvocationType: "RequestResponse",
        Payload: JSON.stringify({
          to: email,
          code,
          type,
          ttlMinutes: Math.floor(RedisTTL.EMAIL_VERIFICATION_CODE / 60),
        }),
      })
      .promise();

    if (invokeResult.FunctionError) {
      throw new InfrastructureException(
        "EMAIL_SEND_LAMBDA_ERROR",
        "이메일 전송 Lambda 실행에 실패했습니다.",
        { functionError: invokeResult.FunctionError },
      );
    }

    const lambdaResponse = this.parseEmailSendLambdaPayload(
      invokeResult.Payload,
    );
    const statusCode = lambdaResponse.statusCode ?? 200;

    if (statusCode < 200 || statusCode >= 300) {
      throw new InfrastructureException(
        "EMAIL_SEND_FAILED",
        "이메일 전송에 실패했습니다.",
        { statusCode, body: lambdaResponse.body },
      );
    }
  }

  private parseEmailSendLambdaPayload(
    payload: Lambda.InvocationResponse["Payload"],
  ): EmailSendLambdaResponse {
    if (!payload) {
      throw new InfrastructureException(
        "EMAIL_SEND_EMPTY_RESPONSE",
        "이메일 전송 Lambda 응답이 비어 있습니다.",
      );
    }

    const rawPayload =
      typeof payload === "string"
        ? payload
        : Buffer.from(payload as Buffer | Uint8Array).toString("utf-8");

    return JSON.parse(rawPayload) as EmailSendLambdaResponse;
  }

  // 비밀번호 재설정
  async resetPassword(email: string, newPassword: string): Promise<void> {
    const verified = await redis.get(
      RedisKeys.emailVerified(EmailVerifyTypeEnum.RESET_PASSWORD, email),
    );
    if (!verified) {
      throw new UnauthorizedException("A007", "이메일 인증이 필요합니다.");
    }

    const user = await this.authRepository.findUserByEmail(email);
    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }

    await redis.del(
      RedisKeys.emailVerified(EmailVerifyTypeEnum.RESET_PASSWORD, email),
    );

    const hashedPassword = await hashingString(newPassword);
    await this.authRepository.updatePassword(user.id, hashedPassword);

    // 비밀번호 변경 시 기존 세션 로그아웃
    await this.clearUserSession(user.id);
  }

  // 닉네임 수정
  async updateNickname(
    userId: bigint,
    newNickname: string,
  ): Promise<UpdateNicknameResponseDto> {
    // 현재 사용자 조회
    const user = await this.authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }
    if (user.nickname === newNickname) {
      throw new ConflictException("U008", "현재 닉네임과 동일합니다.");
    }
    const isNicknameAvailable = await this.checkNicknameDuplicate(newNickname);
    if (!isNicknameAvailable) {
      throw new ConflictException("U009", "이미 사용 중인 닉네임입니다.");
    }
    // 닉네임 업데이트
    const updatedUser = await this.authRepository.updateNickname(
      userId,
      newNickname,
    );

    return new UpdateNicknameResponseDto(updatedUser);
  }
  // 닉네임 중복 확인
  async checkNicknameDuplicate(
    nickname: string,
    excludeUserId?: bigint,
  ): Promise<boolean> {
    const existingUser = await this.authRepository.findUserByNickname(nickname);

    if (existingUser && existingUser.id !== excludeUserId) {
      return false; // 중복
    }
    return true; // 사용 가능
  }
  // 목표 수정
  async updateGoal(
    userId: bigint,
    newGoal: string,
  ): Promise<UpdateGoalResponseDto> {
    // 현재 사용자 조회
    const user = await this.authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }
    // 현재 목표 동일한지 확인
    if (user.goal === newGoal) {
      throw new ConflictException("U008", "현재 목표와 동일합니다.");
    }

    // 목표 업데이트
    const updatedUser = await this.authRepository.updateGoal(userId, newGoal);

    return new UpdateGoalResponseDto(updatedUser);
  }
  /**
   * 비밀번호 확인 (rate limiting 적용)
   */
  async verifyPassword(
    userId: bigint,
    password: string,
    type: VerifyPasswordTypeEnum, // 수정: type 파라미터 추가
  ): Promise<boolean> {
    // 수정: Redis 키를 타입별로 분리
    const rateLimitKey = RedisKeys.passwordVerifyRateLimit(type, userId);
    const verifiedKey = RedisKeys.passwordVerified(type, userId);

    // Rate limiting 체크
    const attempts = await redis.get(rateLimitKey);
    if (attempts && parseInt(attempts) >= Limits.PASSWORD_VERIFY_MAX_ATTEMPTS) {
      throw new UnauthorizedException(
        "A014",
        `비밀번호 확인 시도 횟수를 초과했습니다. ${Math.floor(RedisTTL.PASSWORD_RATE_LIMIT / 60)}분 후 다시 시도해주세요.`,
      );
    }

    // 사용자 조회
    const user = await this.authRepository.findUserById(userId);
    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }

    // 소셜 로그인 사용자 체크
    if (PasswordUtil.isSocialUser(user.password)) {
      throw new UnauthorizedException(
        "U010",
        "소셜 로그인 계정은 비밀번호가 설정되지 않았습니다.",
      );
    }

    // 비밀번호 비교
    const isValid = await compareHash(password, user.password!);

    if (!isValid) {
      // 실패 시 시도 횟수 증가 및 TTL 설정
      const newCount = await redis.incr(rateLimitKey);
      if (newCount === 1) {
        await redis.expire(rateLimitKey, RedisTTL.PASSWORD_RATE_LIMIT);
      }
      console.log({
        event: "password_verify_failed",
        userId: user.id.toString(),
        type,
        timestamp: new Date(),
      });
      return false;
    }

    // 성공 시 Redis에 검증 상태 저장 (5분간 유효)
    await redis.set(verifiedKey, "true", { EX: RedisTTL.PASSWORD_VERIFIED });

    // 실패 횟수 초기화
    await redis.del(rateLimitKey);

    return isValid;
  }

  /**
   * 비밀번호 설정/변경 (통합)
   * - 소셜 로그인 사용자: 비밀번호 설정
   * - 일반 사용자: 비밀번호 변경 (프론트에서 verify-password 먼저 호출 필요)
   */
  async updatePassword(
    userId: bigint,
    newPassword: string,
  ): Promise<UpdatePasswordResponseDto> {
    const user = await this.authRepository.findUserById(userId);

    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }

    const isSocialUser = PasswordUtil.isSocialUser(user.password);

    // 일반 사용자: 검증 상태 확인
    if (!isSocialUser) {
      const verified = await redis.get(
        RedisKeys.passwordVerified(
          VerifyPasswordTypeEnum.CHANGE_PASSWORD,
          userId,
        ),
      );

      if (!verified) {
        throw new UnauthorizedException(
          "A015",
          "현재 비밀번호 확인이 필요합니다.",
        );
      }
      const isSame = await compareHash(newPassword, user.password!);
      if (isSame) {
        throw new ConflictException(
          "U012",
          "현재 비밀번호와 동일한 비밀번호로 변경할 수 없습니다.",
        );
      }
      // 일회용: 사용 후 삭제
      await redis.del(
        RedisKeys.passwordVerified(
          VerifyPasswordTypeEnum.CHANGE_PASSWORD,
          userId,
        ),
      );
    }

    // 비밀번호 변경
    const hashedPassword = await hashingString(newPassword);
    await this.authRepository.updatePassword(userId, hashedPassword);
    await this.clearUserSession(userId);

    const updatedUser = await this.authRepository.findUserById(userId);
    return new UpdatePasswordResponseDto(updatedUser!);
  }

  // 회원 탈퇴
  async deleteAccount(userId: bigint, sid: string): Promise<void> {
    const user = await this.authRepository.findUserById(userId);

    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }

    // 비밀번호 확인/카카오/구글 중 재인증 성공했는지 확인
    const isVerified = await this.checkReauthVerification(userId);

    if (!isVerified) {
      throw new UnauthorizedException(
        "A016",
        "본인 확인이 필요합니다. 비밀번호 확인 혹은 소셜 계정으로 재인증해주세요.",
      );
    }
    // 카카오 연결 끊기 (트랜잭션 전에 처리 — 실패해도 탈퇴는 진행)
    const kakaoOauth = user.oauth.find(
      (o) => o.provider === OauthProvider.KAKAO,
    );
    if (kakaoOauth) {
      await this.kakaoOAuthService.unlinkUser(kakaoOauth.uid);
    }
    // Apple 토큰 폐기 (App Store 심사 가이드라인 5.1.1(v) — 실패해도 탈퇴는 진행)
    const appleOauth = user.oauth.find(
      (o) => o.provider === OauthProvider.APPLE,
    );
    if (appleOauth?.refreshToken) {
      await this.appleOAuthService.revokeToken(appleOauth.refreshToken);
    }
    await this.prisma.$transaction(async (tx) => {
      await this.authRepository.deleteUser(userId, tx);
    });

    // 검증 완료 후 Redis 키 삭제
    try {
      await this.clearReauthVerification(userId);
    } catch (error) {
      console.error("Failed to clear reauth verification:", error);
    }

    // 세션 정리 (실패해도 자동 만료됨)
    try {
      await this.clearUserSession(userId);
    } catch (error) {
      // 세션 삭제 실패는 로그만 남김 (TTL로 자동 만료되므로 치명적이지 않음)
      console.error("Failed to clear user session:", error);
    }
  }

  // 모든 재인증 방법 체크
  private async checkReauthVerification(userId: bigint): Promise<boolean> {
    const checks = await Promise.all([
      redis.get(RedisKeys.deleteAccountVerified(userId)), // 소셜(구글/카카오/네이버)
      redis.get(
        RedisKeys.passwordVerified(
          VerifyPasswordTypeEnum.DELETE_ACCOUNT,
          userId,
        ),
      ), // 로컬
    ]);

    return checks.some((result) => result !== null);
  }

  // 모든 재인증 관련 Redis 키 삭제
  private async clearReauthVerification(userId: bigint): Promise<void> {
    await Promise.all([
      redis.del(RedisKeys.deleteAccountVerified(userId)),
      redis.del(
        RedisKeys.passwordVerified(
          VerifyPasswordTypeEnum.DELETE_ACCOUNT,
          userId,
        ),
      ),
    ]);
  }
  async getMyProfile(userId: bigint): Promise<UserProfileResponseDto> {
    const user = await this.authRepository.findUserById(userId);

    if (!user) {
      throw new NotFoundException("U001", "존재하지 않는 계정입니다.");
    }

    return new UserProfileResponseDto(user);
  }

  //구글 재인증 URL (탈퇴용)
  async getGoogleReauthUrl(userId: bigint): Promise<string> {
    return this.getReauthUrl(OauthProvider.GOOGLE, userId);
  }
  //카카오 재인증 URL (탈퇴용)
  async getKakaoReauthUrl(userId: bigint): Promise<string> {
    return this.getReauthUrl(OauthProvider.KAKAO, userId);
  }
  // 재인증 URL 생성 헬퍼 메서드(구글/카카오 공통)
  private async getReauthUrl(
    provider: OauthProvider,
    userId: bigint,
  ): Promise<string> {
    const randomId = randomBytes(32).toString("hex");
    const state = `reauth_${randomId}`;
    const stateKey = RedisKeys.oauthReauthState(state);

    await redis.set(stateKey, userId.toString(), { EX: RedisTTL.OAUTH_STATE });

    // provider에 따라 OAuth 선택
    if (provider === OauthProvider.GOOGLE) {
      return this.googleOAuthService.getAuthUrl(state);
    } else if (provider === OauthProvider.KAKAO) {
      return this.kakaoOAuthService.getAuthUrl(state);
    }
    throw new Error(`Unsupported OAuth provider: ${provider}`);
  }

  //OAuth 재인증 처리 (구글/카카오 공통)
  private async handleOAuthReauth(
    provider: OauthProvider,
    state: string,
    code: string,
  ): Promise<boolean> {
    if (!state.startsWith("reauth_")) {
      return false; // 일반 로그인
    }

    // 재인증 데이터 조회
    const reauthKey = RedisKeys.oauthReauthState(state);
    let userId: string | null;

    try {
      userId = await redis.get(reauthKey);
    } catch (error) {
      console.error("Redis error during reauth lookup:", error);
      throw new InfrastructureException("I001", "시스템 오류가 발생했습니다.");
    }

    if (!userId) {
      throw new UnauthorizedException("A018", "재인증 세션이 만료되었습니다.");
    }

    // provider에 따라 사용자 정보 가져오기
    let uid: string;
    if (provider === OauthProvider.GOOGLE) {
      const googleUserInfo = await this.googleOAuthService.getUserInfo(code);
      uid = googleUserInfo.googleUid;
    } else if (provider === OauthProvider.KAKAO) {
      const kakaoUserInfo = await this.kakaoOAuthService.getUserInfo(code);
      uid = kakaoUserInfo.kakaoUid;
    } else {
      throw new Error(`Unsupported OAuth provider: ${provider}`);
    }

    // 본인 확인
    const user = await this.authRepository.findUserById(BigInt(userId));
    if (!user) {
      throw new UnauthorizedException("A004", "사용자를 찾을 수 없습니다.");
    }

    const existingOauth = await this.authRepository.findOauthByUserId(
      BigInt(userId),
      provider,
    );

    if (!existingOauth || existingOauth.uid !== uid) {
      throw new UnauthorizedException("A017", "본인 확인에 실패했습니다.");
    }

    // Redis 장애 처리 추가
    try {
      await redis
        .multi()
        .set(RedisKeys.deleteAccountVerified(BigInt(userId)), "true", {
          EX: RedisTTL.DELETE_ACCOUNT_VERIFIED,
        })
        .del(reauthKey)
        .exec();
    } catch (error) {
      console.error("Redis error during reauth verification save:", error);
      throw new InfrastructureException("I001", "시스템 오류가 발생했습니다.");
    }

    return true;
  }

  //구글 재인증 처리 (탈퇴용)
  async handleGoogleReauth(state: string, code: string): Promise<boolean> {
    return this.handleOAuthReauth(OauthProvider.GOOGLE, state, code);
  }

  //카카오 재인증 처리 (탈퇴용)
  async handleKakaoReauth(state: string, code: string): Promise<boolean> {
    return this.handleOAuthReauth(OauthProvider.KAKAO, state, code);
  }
}
