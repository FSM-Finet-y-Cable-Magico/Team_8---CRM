import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { UserModule } from '../module-access.policy';

export class ModuleGrantDto {
  @IsIn(['CRM', 'INVENTARIO', 'TERRENO']) modulo!: UserModule;
  @IsString() @MaxLength(40) perfil!: string;
  @IsOptional() @IsInt() @Min(1) idEmpresa!: number | null;
}

export class CreateUserDto {
  @IsString() @MinLength(1) @MaxLength(80) nombreCompleto!: string;
  @IsEmail() @MaxLength(120) email!: string;
  @IsOptional() @IsInt() @Min(1) idEmpresa?: number;
  @ValidateIf(o => o.accesos === undefined) @IsInt() @Min(1) roleId!: number;
  @IsOptional() @IsArray() @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => ModuleGrantDto) accesos?: ModuleGrantDto[];
  @IsOptional() @IsInt() @Min(0) accessVersion?: number;
  @IsOptional() @IsBoolean() adoptLegacy?: boolean;
  @IsOptional() @IsString() @Matches(/^[a-z0-9][a-z0-9._-]{2,49}$/) nombreUsuario?: string;
  @IsOptional() @IsString() @MaxLength(12) rut?: string;
}

export class SaveUserDto extends CreateUserDto {
  @IsBoolean() activo!: boolean;
}

export class CompleteUserAccessDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{43}$/) token!: string;
  @IsString() @MinLength(12) @MaxLength(72) password!: string;
}

export class UserStatusDto {
  @IsBoolean() activo!: boolean;
}

export class RevokeModuleDto {
  @IsInt() @Min(1) accessVersion!: number;
}
