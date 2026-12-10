import { User, Oauth } from "@prisma/client";

export class RegisterResponseDto {
  readonly id: string;
  readonly createdAt: string;
  constructor(entity: User) {
    this.id = entity.id.toString();
    this.createdAt = entity.createdAt.toISOString();
  }
}

export class LoginResponseDto {
  readonly id: string;
  readonly email: string;
  readonly nickname: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  constructor(entity: User, tokens: { accessToken: string; refreshToken: string }) {
    this.id = entity.id.toString();
    this.email = entity.email;
    this.nickname = entity.nickname;
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
  }
}

export class RefreshResponseDto {
  readonly accessToken: string;
  constructor(accessToken: string) {
    this.accessToken = accessToken;
  }
}

export class OAuthUrlResponseDto {
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
}

export class OAuthTokenResponseDto {
  readonly accessToken: string;
  readonly refreshToken: string;
  constructor(tokens: { accessToken: string; refreshToken: string }) {
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
  }
}

export class AppleLoginResponseDto extends OAuthTokenResponseDto {
  readonly isNewUser: boolean;
  constructor(
    tokens: { accessToken: string; refreshToken: string },
    isNewUser: boolean,
  ) {
    super(tokens);
    this.isNewUser = isNewUser;
  }
}

export class UpdateNicknameResponseDto {
  readonly id: string;
  readonly nickname: string;
  readonly updatedAt: string;

  constructor(entity: User) {
    this.id = entity.id.toString();
    this.nickname = entity.nickname;
    this.updatedAt = (entity.updatedAt || new Date()).toISOString();
  }
}

export class UpdateGoalResponseDto {
  readonly id: string;
  readonly goal: string;
  readonly updatedAt: string;

  constructor(entity: User) {
    this.id = entity.id.toString();
    this.goal = entity.goal!;
    this.updatedAt = (entity.updatedAt || new Date()).toISOString();
  }
}
export class UserProfileResponseDto {
  readonly id: string;
  readonly email: string;
  readonly nickname: string;
  readonly goal: string | null;
  readonly hasPassword: boolean;
  readonly providers: string[]; // 배열로 변경

  constructor(entity: User & { oauth: Oauth[] }) {
    this.id = entity.id.toString();
    this.email = entity.email;
    this.nickname = entity.nickname;
    this.goal = entity.goal;
    this.hasPassword = !!entity.password;

    // 이메일 가입이면 "email", OAuth가 있으면 provider 추가
    const oauthProviders = entity.oauth.map((o) => o.provider.toLowerCase());
    this.providers = this.hasPassword
      ? ["email", ...oauthProviders]
      : oauthProviders;
  }
}

export class UpdatePasswordResponseDto {
  readonly id: string;
  readonly updatedAt: string;

  constructor(entity: User) {
    this.id = entity.id.toString();
    this.updatedAt = (entity.updatedAt || new Date()).toISOString();
  }
}
