import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Patch, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { Actor, CurrentActor } from '../../common/auth-context';
import { CursorQuery } from '../../common/pagination';
import { ModerationService } from '../moderation/moderation.service';
import { StoriesService, StoryEntryVisibility } from './stories.service';

const REASONS = ['spam', 'harassment', 'hate', 'fraud', 'impersonation', 'privacy', 'unsafe', 'misinformation', 'other'] as const;
const VISIBILITIES = ['private', 'shared'] as const;

class CreateEntryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(140) title?: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(20000) body: string;
  @ApiProperty({ enum: VISIBILITIES }) @IsIn(VISIBILITIES as unknown as string[]) visibility: StoryEntryVisibility;
  @ApiPropertyOptional({ type: [String], description: 'Followers to share this entry with — only used when visibility is "shared"' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  shareWithUserIds?: string[];
}

class UpdateEntryDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(140) title?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(1) @MaxLength(20000) body?: string;
  @ApiPropertyOptional({ enum: VISIBILITIES }) @IsOptional() @IsIn(VISIBILITIES as unknown as string[]) visibility?: StoryEntryVisibility;
}

class AddSharesDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  userIds: string[];
}

class EntryReportDto {
  @ApiProperty() @IsUUID() targetId: string;
  @ApiProperty({ enum: REASONS }) @IsIn(REASONS as unknown as string[]) reason: (typeof REASONS)[number];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) details?: string;
}

@ApiTags('stories')
@Controller({ path: 'stories', version: '1' })
export class StoriesController {
  constructor(
    private readonly svc: StoriesService,
    private readonly moderation: ModerationService,
  ) {}

  @Post()
  create(@CurrentActor() actor: Actor, @Body() dto: CreateEntryDto) {
    return this.svc.create(actor, dto);
  }

  @Get('mine')
  mine(@CurrentActor() actor: Actor, @Query() q: CursorQuery) {
    return this.svc.myEntries(actor, q);
  }

  @Get('shared-with-me')
  sharedWithMe(@CurrentActor() actor: Actor, @Query() q: CursorQuery) {
    return this.svc.sharedWithMe(actor, q);
  }

  @Get(':entryId')
  detail(@CurrentActor() actor: Actor, @Param('entryId', ParseUUIDPipe) entryId: string) {
    return this.svc.detail(actor, entryId);
  }

  @Patch(':entryId')
  update(@CurrentActor() actor: Actor, @Param('entryId', ParseUUIDPipe) entryId: string, @Body() dto: UpdateEntryDto) {
    return this.svc.update(actor, entryId, dto);
  }

  @Delete(':entryId')
  @HttpCode(204)
  remove(@CurrentActor() actor: Actor, @Param('entryId', ParseUUIDPipe) entryId: string) {
    return this.svc.remove(actor, entryId);
  }

  @Get(':entryId/shares')
  shares(@CurrentActor() actor: Actor, @Param('entryId', ParseUUIDPipe) entryId: string, @Query() q: CursorQuery) {
    return this.svc.shares(actor, entryId, q);
  }

  @Post(':entryId/shares')
  @HttpCode(200)
  addShares(@CurrentActor() actor: Actor, @Param('entryId', ParseUUIDPipe) entryId: string, @Body() dto: AddSharesDto) {
    return this.svc.addShares(actor, entryId, dto.userIds);
  }

  @Delete(':entryId/shares/:userId')
  @HttpCode(204)
  removeShare(@CurrentActor() actor: Actor, @Param('entryId', ParseUUIDPipe) entryId: string, @Param('userId', ParseUUIDPipe) userId: string) {
    return this.svc.removeShare(actor, entryId, userId);
  }

  @Post('reports')
  report(@CurrentActor() actor: Actor, @Body() dto: EntryReportDto) {
    return this.moderation.report(actor, { ...dto, targetType: 'story_entry' }, (_t, id) => this.svc.canSeeTarget(actor, id));
  }
}
