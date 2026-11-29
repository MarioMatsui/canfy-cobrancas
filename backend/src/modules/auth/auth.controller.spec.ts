import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

describe('AuthController.getMe', () => {
  it('retorna o usuário já carregado pela JwtStrategy, sem nova consulta', () => {
    const validateUser = jest.fn();
    const controller = new AuthController({ validateUser } as unknown as AuthService);
    const user = { id: 'u1', email: 'a@b.c', name: 'A', role: 'ADMIN' };
    expect(controller.getMe({ user })).toBe(user);
    expect(validateUser).not.toHaveBeenCalled();
  });
});
