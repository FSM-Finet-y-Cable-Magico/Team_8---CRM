import { Body, Controller, Delete, Get, Header, Param, ParseIntPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { CompleteUserAccessDto, CreateUserDto, SaveUserDto, UserStatusDto } from './dto/save-user.dto';
import { AuthUser } from '../common/auth.types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ACCESS_ROLES } from '../common/permissions';
import { AssignRoleDto } from './dto/assign-role.dto';
import { UsersService } from './users.service';

@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...ACCESS_ROLES.ADMIN_ONLY)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  list() {
    return this.usersService.list();
  }

  @Post()
  create(@Body() dto: CreateUserDto, @CurrentUser() user: AuthUser) { return this.usersService.create(dto, user); }

  @Patch(':id')
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: SaveUserDto, @CurrentUser() user: AuthUser) { return this.usersService.save(id, dto, user); }

  @Post(':id/access-link')
  accessLink(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) {
    return this.usersService.requestAccessLink(id, user);
  }

  @Patch(':id/status')
  status(@Param('id', ParseIntPipe) id: number, @Body() dto: UserStatusDto, @CurrentUser() user: AuthUser) {
    return this.usersService.setActive(id, dto.activo, user);
  }

  @Delete(':id')
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthUser) { return this.usersService.remove(id, user); }

  @Get('roles')
  roles() {
    return this.usersService.roles();
  }

  @Patch(':id/role')
  assignRole(
    @Param('id', ParseIntPipe) userId: number,
    @Body() dto: AssignRoleDto,
    @CurrentUser() currentUser: AuthUser,
  ) {
    return this.usersService.assignRole(userId, dto.roleId, currentUser);
  }
}

@Controller('user-access')
export class PublicUserAccessController {
  constructor(private readonly usersService: UsersService) {}

  @Post('complete')
  @Header('Cache-Control', 'no-store')
  complete(@Body() dto: CompleteUserAccessDto) {
    return this.usersService.completeAccess(dto.token, dto.password);
  }
}
