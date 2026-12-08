import * as migration_20261016_230000_bind_agenstudio_linkedin_channel from './20261016_230000_bind_agenstudio_linkedin_channel'
import * as migration_20261016_185500_recreate_agenstudio_drafts from './20261016_185500_recreate_agenstudio_drafts'
import * as migration_20261016_062000_add_linkedin_hashtags from './20261016_062000_add_linkedin_hashtags'
import * as migration_20261016_000500_refresh_linkedin_drafts from './20261016_000500_refresh_linkedin_drafts'
import * as migration_20261015_224500_add_buffer_outbox from './20261015_224500_add_buffer_outbox'
import * as migration_20261015_162000_archive_ecommerce_duplicate from './20261015_162000_archive_ecommerce_duplicate'
import * as migration_20261015_161000_repair_article_translations from './20261015_161000_repair_article_translations'
import * as migration_20260909_073929 from './20260909_073929'
import * as migration_20260909_075327 from './20260909_075327'
import * as migration_20260909_075411 from './20260909_075411'
import * as migration_20260910_202858_add_media_prefix from './20260910_202858_add_media_prefix'
import * as migration_20261011_232139_add_post_answer_fields from './20261011_232139_add_post_answer_fields'
import * as migration_20261011_232733_add_author_public_profile from './20261011_232733_add_author_public_profile'
import * as migration_20261014_121500_add_mcp_oauth from './20261014_121500_add_mcp_oauth'

import * as migration_20261029_104000_enable_post_trash from './20261029_104000_enable_post_trash'
import * as migration_20261030_093000_retire_categories from './20261030_093000_retire_categories'
import * as migration_20261101_160000_article_views from './20261101_160000_article_views'

import * as migration_20261206_150000_revision_pins from './20261206_150000_revision_pins'

import * as migration_20261208_090000_social_intents from './20261208_090000_social_intents'

export const migrations = [
  // Keep migrations in chronological order.
  {
    up: migration_20260909_073929.up,
    down: migration_20260909_073929.down,
    name: '20260909_073929',
  },
  {
    up: migration_20260909_075327.up,
    down: migration_20260909_075327.down,
    name: '20260909_075327',
  },
  {
    up: migration_20260909_075411.up,
    down: migration_20260909_075411.down,
    name: '20260909_075411',
  },
  {
    up: migration_20260910_202858_add_media_prefix.up,
    down: migration_20260910_202858_add_media_prefix.down,
    name: '20260910_202858_add_media_prefix',
  },
  {
    up: migration_20261011_232139_add_post_answer_fields.up,
    down: migration_20261011_232139_add_post_answer_fields.down,
    name: '20261011_232139_add_post_answer_fields',
  },
  {
    up: migration_20261011_232733_add_author_public_profile.up,
    down: migration_20261011_232733_add_author_public_profile.down,
    name: '20261011_232733_add_author_public_profile',
  },
  { up: migration_20261014_121500_add_mcp_oauth.up, down: migration_20261014_121500_add_mcp_oauth.down, name: '20261014_121500_add_mcp_oauth' },
  { up: migration_20261015_161000_repair_article_translations.up, down: migration_20261015_161000_repair_article_translations.down, name: '20261015_161000_repair_article_translations' },
  { up: migration_20261015_162000_archive_ecommerce_duplicate.up, down: migration_20261015_162000_archive_ecommerce_duplicate.down, name: '20261015_162000_archive_ecommerce_duplicate' },
  { up: migration_20261015_224500_add_buffer_outbox.up, down: migration_20261015_224500_add_buffer_outbox.down, name: '20261015_224500_add_buffer_outbox' },
  { up: migration_20261016_000500_refresh_linkedin_drafts.up, down: migration_20261016_000500_refresh_linkedin_drafts.down, name: '20261016_000500_refresh_linkedin_drafts' },
  { up: migration_20261016_062000_add_linkedin_hashtags.up, down: migration_20261016_062000_add_linkedin_hashtags.down, name: '20261016_062000_add_linkedin_hashtags' },
  { up: migration_20261016_185500_recreate_agenstudio_drafts.up, down: migration_20261016_185500_recreate_agenstudio_drafts.down, name: '20261016_185500_recreate_agenstudio_drafts' },
  { up: migration_20261016_230000_bind_agenstudio_linkedin_channel.up, down: migration_20261016_230000_bind_agenstudio_linkedin_channel.down, name: '20261016_230000_bind_agenstudio_linkedin_channel' },
  { up: migration_20261029_104000_enable_post_trash.up, down: migration_20261029_104000_enable_post_trash.down, name: '20261029_104000_enable_post_trash' },
  {
    up: migration_20261030_093000_retire_categories.up,
    down: migration_20261030_093000_retire_categories.down,
    name: '20261030_093000_retire_categories',
  },
  {
    up: migration_20261101_160000_article_views.up,
    down: migration_20261101_160000_article_views.down,
    name: '20261101_160000_article_views',
  },
  {
    up: migration_20261206_150000_revision_pins.up,
    down: migration_20261206_150000_revision_pins.down,
    name: '20261206_150000_revision_pins',
  },
  {
    up: migration_20261208_090000_social_intents.up,
    down: migration_20261208_090000_social_intents.down,
    name: '20261208_090000_social_intents',
  },
]
