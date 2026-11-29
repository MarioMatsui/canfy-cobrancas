import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../common/prisma/prisma.service';
import * as crypto from 'crypto';
import { promisify } from 'util';

// Mesmo algoritmo/parametros de sempre; a versao assincrona apenas evita
// bloquear o event loop durante as 100k iteracoes do PBKDF2.
const pbkdf2 = promisify(crypto.pbkdf2);

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
  ) {}

  private async hashPassword(password: string, salt: string): Promise<string> {
    return (await pbkdf2(password, salt, 100000, 64, 'sha512')).toString('hex');
  }

  async register(email: string, password: string, name: string, role: 'ADMIN' | 'ATTENDANT' = 'ATTENDANT') {
    const salt = crypto.randomBytes(32).toString('hex');
    const hashedPassword = await this.hashPassword(password, salt);

    const user = await this.prisma.user.create({
      data: {
        email,
        password: hashedPassword,
        salt,
        name,
        role,
      },
    });

    const token = this.jwtService.sign({ sub: user.id, email: user.email, role: user.role });
    return { access_token: token, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  }

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (!user) {
      throw new UnauthorizedException('Credenciais inválidas');
    }

    const hashedPassword = await this.hashPassword(password, user.salt);

    if (hashedPassword !== user.password) {
      throw new UnauthorizedException('Credenciais inválidas');
    }

    const token = this.jwtService.sign({ sub: user.id, email: user.email, role: user.role });
    return { access_token: token, user: { id: user.id, email: user.email, name: user.name, role: user.role } };
  }

  async validateUser(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, role: true },
    });
  }
}
