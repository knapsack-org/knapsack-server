import { Controller, Get, Inject, Module } from '@nestjs/common';
import { apiEnvSchema, loadConfig, type ApiEnv } from '@ks/config';
import type { AlgorithmCatalog } from '@ks/contracts';
import { createDeps } from '../../orchestrator/src/deps';
import type { Deps } from '../../orchestrator/src/steps';
import { joseVerifier, type TokenVerifier } from './access';
import { JwtGuard } from './auth';
import { loadCatalog, RequestValidator } from './catalog';
import { AlgorithmsController, MeController, PublicRunsController, RunsController } from './runs.controller';
import { API_CONFIG, CATALOG, DEPS, TOKEN_VERIFIER } from './tokens';

@Controller('health')
export class HealthController {
  constructor(@Inject(API_CONFIG) private readonly config: ApiEnv) {}

  @Get()
  health(): { status: 'ok'; version: string } {
    return { status: 'ok', version: this.config.SERVER_VERSION };
  }
}

/** api (PLAN §6): runs, algorithms, health, me and the public showcase runs (ADR 0028). Orchestrator steps run in-process (LocalRunner) when LOCAL=1. */
@Module({
  controllers: [HealthController, AlgorithmsController, RunsController, MeController, PublicRunsController],
  providers: [
    { provide: API_CONFIG, useFactory: (): ApiEnv => loadConfig(apiEnvSchema) },
    { provide: DEPS, inject: [API_CONFIG], useFactory: (config: ApiEnv): Deps => createDeps(config, { local: config.LOCAL }) },
    { provide: CATALOG, inject: [API_CONFIG], useFactory: (config: ApiEnv): AlgorithmCatalog => loadCatalog(config.CATALOG_DIR) },
    { provide: TOKEN_VERIFIER, inject: [API_CONFIG], useFactory: (config: ApiEnv): TokenVerifier => joseVerifier(config) },
    { provide: RequestValidator, inject: [CATALOG], useFactory: (catalog: AlgorithmCatalog) => new RequestValidator(catalog) },
    JwtGuard,
  ],
})
export class AppModule {}
