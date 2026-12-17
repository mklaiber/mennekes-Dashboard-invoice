# Änderungsverlauf

## 1.4.0

- Neue Home-Assistant-Sensoren: Energie, Erstattung und Anzahl der Ladevorgänge
  im laufenden Monat, Energie und Erstattung des Vormonats, der zuletzt
  abgeschlossene Ladevorgang (Energie, Erstattung, Dauer, Ende, Ladekarte) und
  „Unbekannte Karte“. Das Online-Tool ab dieser Version liefert die Werte mit;
  ein älteres zeigt sie als „nicht verfügbar“. Es gibt keinen neuen Zugang.

## 1.3.2

- Fehler behoben: Wechselte die Wallbox mitten in einer Ladung den Zustand
  (Auto pausiert und lädt wieder an), meldete der Connector denselben Vorgang
  mehrfach unter verschiedenen Startzeiten. Die Energie ist der kumulierte
  Wert der Sitzung, die Abrechnung zählte sie dadurch mehrfach. Ein neuer
  Vorgang mit demselben Beginn und derselben Karte gilt jetzt als Fortsetzung
  und wird mit demselben Beginn gemeldet.

## 1.3.1

- Fehler behoben: Die Karten-UID (Modbus-Register 720) wurde nur gelesen, wenn
  auch die Sitzungsregister (716/718) lesbar waren. Fehlt eines davon auf der
  jeweiligen Firmware, ging damit auch die UID verloren. Jedes Register wird
  jetzt einzeln gelesen.
- Eine Modbus-Fehlerantwort („Register gibt es nicht") baut die Verbindung
  nicht mehr jedes Mal ab und wieder auf – nur echte Übertragungsfehler tun das.

## 1.2.0

- **Modbus-TCP-Unterstützung** für MENNEKES AMTRON Professional/Professional+/
  ChargeControl, AMEDIO Professional und verwandte Bender-CC-Plattform-Geräte:
  diese Geräteklasse hat laut offizieller Anleitung **keine REST-Schnittstelle**
  – die in 1.1.0 vorbelegte REST/MHCP-Konfiguration war für sie nicht nutzbar.
  Neue Option `wallbox_protocol` (`modbus`, jetzt Vorgabe, oder `rest` für die
  ältere Xtra/Premium-Generation) sowie `wallbox_modbus_port`/
  `wallbox_modbus_unit_id`. Register-Adressen aus dem quelloffenen
  evcc-Treiber (`charger/bender.go`), der „AMTRON Professional" explizit als
  unterstütztes Produkt führt.
- Da es auch über Modbus kein Verlaufsregister gibt, rekonstruiert das Add-on
  abgeschlossene Ladevorgänge jetzt selbst aus dem Live-Statusverlauf und
  übernimmt sie direkt im schnellen Takt in die Warteschlange – nicht erst mit
  dem langsameren Historie-Takt.
- Fehler behoben: `identify()` erkannte die groß geschriebenen
  AMTRON-Rohfelder (`Start`/`Uid`) nicht und hätte solche Datensätze
  mangels ID stillschweigend verworfen.

## 1.1.0

- Optionale Home-Assistant-Sensoren über MQTT Discovery: legt bei gesetztem
  `mqtt_host` ein Gerät „Mennekes Wallbox" mit Sensoren für Ladeleistung,
  Status, Lädt/Fahrzeug-verbunden, Energie der Sitzung, Zählerstand, Strom,
  Spannung und aktive Ladekarte an. Zeigt bei anhaltenden Fehlversuchen oder
  beim Beenden „nicht verfügbar", statt veraltete Werte stehen zu lassen.
  Ohne `mqtt_host` bleibt das Add-on unverändert ein reiner Vermittler ohne
  Entitäten.
- Vorgabe-Konfiguration jetzt auf eine MENNEKES AMTRON (MHCP/1.0) eingestellt:
  `wallbox_auth_mode: query` mit `wallbox_auth_query_param: DevKey`,
  `endpoint_status: /ChargeData`, `endpoint_sessions: /ChargeRecords` und der
  neue `wallbox_sessions_protocol: amtron-stateful` für deren
  zustandsbehaftete Ladehistorie (Open/Read/Close). Andere
  Firmware-Generationen: Werte wie gewohnt in den Optionen anpassen.
- Neue Option `wallbox_auth_query_param` für Wallboxen, die den Token als
  Query-Parameter statt als Header verlangen (`wallbox_auth_mode: query`).

## 1.0.0

Erste Fassung.

- Liest Live-Zustand und Ladehistorie der Wallbox über deren REST-API
- Übermittelt beides ausgehend an die Online-Abrechnung; keine Portweiterleitung nötig
- Persistente Warteschlange unter `/data`: kein Ladevorgang geht bei einem
  Ausfall von Internet, Gegenstelle oder Strom verloren
- Bereits zugestellte Vorgänge werden nicht erneut gesendet
- Dauerhaft abgelehnte Datensätze werden verworfen, statt die Warteschlange zu blockieren
- Selbsttest beim Start prüft Wallbox und Gegenstelle
- Verweigert den Start, wenn das Ziel ohne TLS angegeben ist
