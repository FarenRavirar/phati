import { readFileSync } from 'node:fs';
import { conferirPaginaDeArquivamento } from '../../../../../../../../lib/territorio/apoio-teste';
import * as rota from './+page';

conferirPaginaDeArquivamento(rota, readFileSync(new URL('./+page.svelte', import.meta.url), 'utf8'), 'subarea', 'desarquivar');
