# WhatsApp por QR code (não oficial)

Caminho alternativo à API oficial (Cloud API / coexistência), usando o protocolo do WhatsApp Web (biblioteca Baileys). **Pode levar ao bloqueio do número.** Use só para atendimento normal.

- Painel: CRM › Conversas › ⚙ WhatsApp › **Conectar por QR code** (ou código de pareamento pelo número).
- Endpoints (login da agência): `GET /api/crm/:clientId/whatsapp/qr`, `POST .../whatsapp/qr/start` `{ fresh?, replace? }`, `POST .../whatsapp/qr/pairing` `{ phone }`, `POST .../whatsapp/qr/logout`.
- Sessão salva em disco fora do deploy: `~/sid-data/whatsapp-qr/c_<cliente>` (troque com `WHATSAPP_QR_DIR`). A Hostinger troca `hbuilds/current` a cada deploy, por isso a pasta fica no home. Nunca copie esses arquivos para o repositório.
- Na subida do servidor, as sessões salvas de quem está no modo QR reabrem sozinhas.
- Mensagens recebidas entram nas mesmas conversas do CRM com `channel: 'qr'`. Grupos, status e canais ficam de fora.
- Ao escanear o QR, as conversas individuais recentes (cerca de 30 dias) entram sozinhas: no máximo 80 conversas, 40 mensagens por conversa e 1200 mensagens por conexão. Na importação não baixa mídia, não abre negócio no funil e não marca essas mensagens como não lidas. Áudio ao vivo é baixado depois, com teto de disco; o histórico tenta baixar só quando alguém aperta play. Foto de perfil usa `profilePictureUrl`, com cache e iniciais se a pessoa escondeu a foto. O arquivo completo continua desligado (`syncFullHistory: false`; chunks `FULL` e de status são recusados, e um chunk acima de 4 MB também). Quem já estava pareado antes precisa desconectar e escanear de novo — o celular só manda esse pacote na hora do pareamento.
- Um modo por vez: conectar por QR desliga o número da API oficial daquele cliente (o painel pede confirmação).
- Proteção contra bloqueio: navegador de desktop comum (Windows/Chrome), sem histórico completo, sem ficar "online" o tempo todo, "digitando…" antes de cada envio, no mínimo 2,5 s entre envios, até 12 por minuto e 120 por hora por cliente.
