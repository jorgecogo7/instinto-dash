# WhatsApp por QR code (não oficial)

Caminho alternativo à API oficial (Cloud API / coexistência), usando o protocolo do WhatsApp Web (biblioteca Baileys). **Pode levar ao bloqueio do número.** Use só para atendimento normal.

- Painel: CRM › Conversas › ⚙ WhatsApp › **Conectar por QR code** (ou código de pareamento pelo número).
- Endpoints (login da agência): `GET /api/crm/:clientId/whatsapp/qr`, `POST .../whatsapp/qr/start` `{ fresh?, replace? }`, `POST .../whatsapp/qr/pairing` `{ phone }`, `POST .../whatsapp/qr/logout`.
- Sessão salva em disco fora do deploy: `~/sid-data/whatsapp-qr/c_<cliente>` (troque com `WHATSAPP_QR_DIR`). A Hostinger troca `hbuilds/current` a cada deploy, por isso a pasta fica no home. Nunca copie esses arquivos para o repositório.
- Na subida do servidor, as sessões salvas de quem está no modo QR reabrem sozinhas.
- Mensagens recebidas entram nas mesmas conversas do CRM com `channel: 'qr'`. Grupos, status, canais e histórico antigo são ignorados.
- Um modo por vez: conectar por QR desliga o número da API oficial daquele cliente (o painel pede confirmação).
- Proteção contra bloqueio: navegador de desktop comum (Windows/Chrome), sem histórico completo, sem ficar "online" o tempo todo, "digitando…" antes de cada envio, no mínimo 2,5 s entre envios, até 12 por minuto e 120 por hora por cliente.
