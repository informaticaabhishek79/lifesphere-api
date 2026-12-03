import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Actor, CurrentActor } from '../../common/auth-context';
import { CursorQuery } from '../../common/pagination';
import { SocialService } from './social.service';

class UpdateSocialProfileDto {
  @ApiPropertyOptional({ enum: ['public', 'followers_only'] }) @IsOptional() @IsIn(['public', 'followers_only']) socialVisibility?: 'public' | 'followers_only';
  @ApiPropertyOptional({ description: 'Keep the default true unless you want FamilyCare circle members to see this profile too.' })
  @IsOptional()
  @IsBoolean()
  hideFromCareCircle?: boolean;
}

class SocialSearchQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) search?: string;
}

class SocialPostDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(5000) body: string;
}

class SocialCommentDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(2000) body: string;
}

@ApiTags('social')
@Controller({ path: 'social', version: '1' })
export class SocialController {
  constructor(private readonly svc: SocialService) {}

  @Get('me')
  me(@CurrentActor() actor: Actor) {
    return this.svc.me(actor);
  }

  @Patch('me')
  updateMe(@CurrentActor() actor: Actor, @Body() dto: UpdateSocialProfileDto) {
    return this.svc.updateMe(actor, dto);
  }

  @Get('people')
  search(@CurrentActor() actor: Actor, @Query() q: SocialSearchQuery & CursorQuery) {
    return this.svc.search(actor, q);
  }

  @Get('people/:userId')
  profile(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.profile(actor, userId);
  }

  @Get('people/:userId/posts')
  userPosts(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string, @Query() q: CursorQuery) {
    return this.svc.userPosts(actor, userId, q);
  }

  @Get('people/:userId/followers')
  followers(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string, @Query() q: CursorQuery) {
    return this.svc.followers(actor, userId, q);
  }

  @Get('people/:userId/following')
  following(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string, @Query() q: CursorQuery) {
    return this.svc.following(actor, userId, q);
  }

  @Post('people/:userId/follow')
  @HttpCode(200)
  follow(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.follow(actor, userId);
  }

  @Delete('people/:userId/follow')
  @HttpCode(204)
  unfollow(@CurrentActor() actor: Actor, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.unfollow(actor, userId);
  }

  @Get('feed')
  feed(@CurrentActor() actor: Actor, @Query() q: CursorQuery) {
    return this.svc.feed(actor, q);
  }

  @Post('posts')
  createPost(@CurrentActor() actor: Actor, @Body() dto: SocialPostDto) {
    return this.svc.createPost(actor, dto.body);
  }

  @Delete('posts/:id')
  @HttpCode(204)
  deletePost(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deletePost(actor, id);
  }

  @Get('posts/:id/comments')
  comments(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Query() q: CursorQuery) {
    return this.svc.comments(actor, id, q);
  }

  @Post('posts/:id/comments')
  addComment(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SocialCommentDto) {
    return this.svc.addComment(actor, id, dto.body);
  }

  @Post('posts/:id/like')
  @HttpCode(200)
  like(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.like(actor, id);
  }

  @Delete('posts/:id/like')
  @HttpCode(204)
  unlike(@CurrentActor() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.unlike(actor, id);
  }
}
