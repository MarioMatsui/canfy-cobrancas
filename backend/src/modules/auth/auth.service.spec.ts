import * as crypto from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { UnauthorizedException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AuthService } from './auth.service';

describe('AuthService.login — hash assíncrono compatível com as senhas já gravadas', () => {
  const salt = 'a'.repeat(64);
  // Hash gerado exatamente como antes (pbkdf2Sync, 100k, 64 bytes, sha512).
  const stored = crypto.pbkdf2Sync('segredo-123', salt, 100000, 64, 'sha512').toString('hex');
  const user = { id: 'u1', email: 'a@b.c', name: 'A', role: 'ADMIN', salt, password: stored };

  function setup() {
    const prisma = { user: { findUnique: jest.fn().mockResolvedValue(user) } };
    const jwt = { sign: jest.fn().mockReturnValue('token') };
    return new AuthService(prisma as unknown as PrismaService, jwt as unknown as JwtService);
  }

  it('aceita a senha correta de um usuário existente', async () => {
    await expect(setup().login('a@b.c', 'segredo-123')).resolves.toEqual({
      access_token: 'token',
      user: { id: 'u1', email: 'a@b.c', name: 'A', role: 'ADMIN' },
    });
  });

  it('rejeita senha incorreta', async () => {
    await expect(setup().login('a@b.c', 'errada')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
