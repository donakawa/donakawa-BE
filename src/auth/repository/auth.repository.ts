import {
  OauthProvider,
  Prisma,
  PrismaClient,
  User,
  Oauth,
} from "@prisma/client";
import { AuthRepositoryInterface } from "./auth.interface.repository";
import { CreateUserCommand } from "../command/create-user.command";

export class AuthRepository implements AuthRepositoryInterface {
  constructor(private readonly prisma: PrismaClient) {}

  async findUserByEmail(
    email: string,
    tx?: Prisma.TransactionClient,
  ): Promise<User | null> {
    const db = tx ?? this.prisma;
    return await db.user.findUnique({ where: { email } });
  }

  async findUserById(
    id: bigint,
    tx?: Prisma.TransactionClient,
  ): Promise<(User & { oauth: Oauth[] }) | null> {
    const db = tx ?? this.prisma;
    return await db.user.findUnique({
      where: { id },
      include: {
        oauth: true, // 추가
      },
    });
  }

  async saveUser(
    command: CreateUserCommand,
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const db = tx ?? this.prisma;
    const user = await db.user.create({
      data: {
        email: command.email,
        password: command.password,
        nickname: command.nickname,
        goal: command.goal,
      },
    });

    const [defaultSkin, defaultAccessory, defaultWallpaper, defaultFloor] =
      await Promise.all([
        db.shopItem.findUnique({
          where: { itemKey: "SKIN_BASIC" },
          select: { id: true },
        }),
        db.shopItem.findUnique({
          where: { itemKey: "ACC_BASIC" },
          select: { id: true },
        }),
        db.shopItem.findUnique({
          where: { itemKey: "WALL_BASIC" },
          select: { id: true },
        }),
        db.shopItem.findUnique({
          where: { itemKey: "FLOOR_BASIC" },
          select: { id: true },
        }),
      ]);

    await db.hamster.create({
      data: {
        userId: user.id,
        skinId: defaultSkin!.id,
        accessoryId: defaultAccessory!.id,
        wallpaperId: defaultWallpaper!.id,
        floorId: defaultFloor!.id,
      },
    });

    return user;
  }

  async updatePassword(
    userId: bigint,
    hashedPassword: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.user.update({
      where: { id: userId },
      data: { password: hashedPassword },
    });
  }

  // 소셜 로그인 정보로 사용자 찾기
  async findUserBySocialProvider(
    provider: OauthProvider,
    uid: string,
    tx?: Prisma.TransactionClient,
  ): Promise<User | null> {
    const db = tx ?? this.prisma;
    const oauth = await db.oauth.findUnique({
      where: {
        provider_uid: {
          // 복합 유니크 키
          provider,
          uid,
        },
      },
      include: {
        user: true,
      },
    });

    return oauth?.user || null;
  }

  // 소셜 로그인 정보 추가
  async createOauth(
    userId: bigint,
    provider: OauthProvider,
    uid: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    await db.oauth.create({
      data: {
        userId,
        provider,
        uid,
      },
    });
  }

  // 사용자의 소셜 로그인 정보 조회
  async findOauthByUserId(
    userId: bigint,
    provider: OauthProvider,
    tx?: Prisma.TransactionClient,
  ): Promise<Oauth | null> {
    const db = tx ?? this.prisma;
    return await db.oauth.findUnique({
      where: {
        userId_provider: {
          // 복합 유니크 키
          userId,
          provider,
        },
      },
    });
  }
  // 소셜 refresh token 저장 (Apple 탈퇴 시 revoke 용)
  async updateOauthRefreshToken(
    userId: bigint,
    provider: OauthProvider,
    refreshToken: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    await db.oauth.update({
      where: { userId_provider: { userId, provider } },
      data: { refreshToken },
    });
  }

  async deleteUser(
    userId: bigint,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;

    // OAuth 정보도 함께 삭제
    // 확장성을 위해 deleteMany 사용
    await db.oauth.deleteMany({
      where: { userId },
    });

    // 사용자 삭제
    await db.user.delete({
      where: { id: userId },
    });
  }
  async updateNickname(
    userId: bigint,
    nickname: string,
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const db = tx ?? this.prisma;
    return await db.user.update({
      where: { id: userId },
      data: { nickname },
    });
  }

  async findUserByNickname(
    nickname: string,
    tx?: Prisma.TransactionClient,
  ): Promise<User | null> {
    const db = tx ?? this.prisma;
    return await db.user.findFirst({ where: { nickname } });
  }

  async updateGoal(
    userId: bigint,
    goal: string,
    tx?: Prisma.TransactionClient,
  ): Promise<User> {
    const db = tx ?? this.prisma;
    return await db.user.update({
      where: { id: userId },
      data: { goal },
    });
  }

  async resetLoginGreetingShown(userId: bigint) {
    return this.prisma.user.update({
      where: {
        id: userId,
      },
      data: {
        loginGreetingShown: false,
      },
    });
  }
}
