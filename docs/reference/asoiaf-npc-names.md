# ASOIAF NPC name coverage

The local generator has 77 profiles and uses the culture of the character being introduced. Myr and Lys have separate profiles, and a YiTish visitor in Volantis keeps a YiTish form. An unknown origin, a mixed port, or a broad label such as Essosi does not select a profile. The GM can leave the character unnamed in those cases.

The [machine-readable manifest](../../src/lib/data/npc-name-profiles.json) owns the culture IDs, spelling variants, original fragments and weighted name forms. `state.culture` and `metadata.culture` in the [character context](../../src/lib/server/turn/characterContext.ts) are free text. The [ASOIAF lore seed](../../src/lib/data/seeds/asoiaf-lorebook.json) supplies setting records and aliases. It has no separate enumerated culture registry.

- **Attested forms** use patterns visible in published names. The generated names are original.
- **Inferred** means the people or region are documented and the examples support a broad naming style. Some of the regional distinctions, including the Dornish variants, are play interpretations.
- **Invented for play** means the group or place is identifiable and its name patterns are speculative. This includes the smallfolk spelling style for Dragonstone and the separate Old Ghis and New Ghis styles.

The generator preserves a supplied family name and any particle already attached to it. It never assigns a noble house or a noble bastard surname. Optional second and third elements are vernacular name components or bynames. Ghiscari particles such as `zo` and `mo` appear only when supplied with a family name. Yi Ti and northern Leng place an explicit family name before the personal name as a play convention.

## Reference basis

- The published maps establish geography and city coverage. Martin’s Westerlands sample provides a primary example of Westerosi names and regional history. [The Lands of Ice and Fire](https://georgerrmartin.com/grrm_book/the-lands-of-ice-and-fire-map-set/), [Jonathan Roberts’s maps](https://www.fantasticmaps.com/the-lands-of-ice-and-fire/), [The Westerlands sample](https://georgerrmartin.com/world-of-ice-and-fire-sample/).
- The novels and `The World of Ice & Fire` distinguish Rhoynar ancestry, the Orphans, the Free Folk and Dornish subdivisions. The appendix also gives examples of translated names for the children of the forest. [Rhoynar](https://awoiaf.westeros.org/index.php/Rhoynar), [Dornishmen](https://awoiaf.westeros.org/index.php/Dornishmen), [Free Folk](https://awoiaf.westeros.org/index.php/Free_Folk), [A Dance with Dragons appendix](https://awoiaf.westeros.org/index.php/A_Dance_with_Dragons-Appendix).
- The nine city-states and Volantene Old Blood are distinct in the lore. The Myrish profile draws on the rhythms of recognizable Myrish forms in the novels. Slaver’s Bay naming examples mostly come from the published story, where regional and social differences can overlap. [Free Cities](https://awoiaf.westeros.org/index.php/Free_Cities), [Myr](https://awoiaf.westeros.org/index.php/Myr), [Volantis](https://awoiaf.westeros.org/index.php/Volantis), [Ghiscari](https://awoiaf.westeros.org/index.php/Ghiscari), [New Ghis](https://awoiaf.westeros.org/index.php/New_Ghis).
- Farther regions and communities use the cited geography and named individuals as anchors where possible. The profiles for northern Leng and the surviving Hyrkoon cities are interpretations for play. [Essos](https://awoiaf.westeros.org/index.php/Essos), [Yi Ti](https://awoiaf.westeros.org/index.php/Yi_Ti), [Leng](https://awoiaf.westeros.org/index.php/Empire_of_Leng), [Patriarchs of Hyrkoon](https://awoiaf.westeros.org/index.php/Patriarchs_of_Hyrkoon), [Summer Isles](https://awoiaf.westeros.org/index.php/Summer_Isles), [Naathi](https://awoiaf.westeros.org/index.php/Naathi).

## Profile index

The examples come from the same seeded generator used by the GM. A campaign’s existing names and aliases can cause the generator to choose another result.

### Westeros

| Culture ID | Tradition | Basis | Seeded examples |
| --- | --- | --- | --- |
| `north` | The North | Inferred | Eldona, Ondric |
| `crannogmen` | Crannogmen of the Neck | Inferred | Lelleen, Merrel |
| `northern-mountain-clans` | Northern mountain clans | Inferred | Haroc, Glanorn |
| `wolfswood-clans` | Wolfswood clans | Invented for play | Steven, Asgald |
| `skagosi` | Skagosi | Inferred | Mornar, Gronil |
| `ironborn` | Ironborn | Attested forms | Svaron, Edran |
| `riverlands` | Riverlands | Inferred | Harard, Aldy |
| `vale` | Vale of Arryn | Inferred | Garys, Perrar |
| `vale-mountain-clans` | Vale mountain clans | Attested forms | Cregock Russetheel, Kettak |
| `sistermen` | Sistermen of the Three Sisters | Inferred | Godord, Berock |
| `westerlands` | Westerlands | Inferred | Lyonren, Lyonin |
| `reach` | The Reach | Inferred | Merelle, Gawane |
| `stormlands` | Stormlands | Inferred | Joryic, Loron |
| `dornish-marches` | Dornish Marches (Reach and Stormlands) | Inferred | Rennen, Tarott |
| `crownlands` | Crownlands | Inferred | Edman, Bennind |
| `kings-landing` | King's Landing | Inferred | Bellin, Addick |
| `crackclaws` | Crackclaws | Invented for play | Crayard, Dorny |
| `dragonstone` | Dragonstone (island smallfolk) | Invented for play | Aldach, Fenen |
| `dragonstone-valyrian` | Dragonstone (Valyrian households) | Inferred | Naelandra, Vaelavel |
| `dornish` | Dornish | Inferred | Qeral, Alyoran |
| `salty-dornish` | Salty Dornish | Inferred | Nelella, Nyrenoro |
| `sandy-dornish` | Sandy Dornish | Inferred | Ysaradal, Qadah |
| `stony-dornish` | Stony Dornish | Inferred | Ellisery, Wylic |
| `greenblood-orphans` | Orphans of the Greenblood | Inferred | Selara, Sorri |
| `andal` | Andals and Andalos | Inferred | Estette, Merald |
| `first-men` | First Men | Inferred | Wyret, Thelald |
| `rhoynar` | Old Rhoyne ancestry | Inferred | Rhecanor, Elzeas |
| `free-folk` | Free Folk | Attested forms | Alvorr Ashmark, Orlock |
| `thenn` | Thenns | Inferred | Irgir, Frigyrd |
| `hornfoots` | Hornfoots | Invented for play | Skarenk, Tarnenk |
| `nightrunners` | Nightrunners | Invented for play | Lowick, Harnill |
| `frozen-shore` | Frozen Shore | Invented for play | Derruk, Norrild Sandbrow |
| `ice-river-clans` | Ice River clans | Invented for play | Storrek, Drossost |
| `cave-dwellers` | Cave-dwelling Free Folk | Invented for play | Vellek, Gollel |
| `giants` | Giants beyond the Wall | Invented for play | Angok, Vumarg Tholun |
| `children-of-the-forest` | Children of the forest (translated names) | Attested forms | Nettlefrond, Mossheart |

### Free Cities

| Culture ID | Tradition | Basis | Seeded examples |
| --- | --- | --- | --- |
| `braavosi` | Braavos | Attested forms | Tessona Merenorro, Lorato |
| `lorathi` | Lorath | Inferred | Vhessesh N'uzhen, Gharoth |
| `lyseni` | Lys | Attested forms | Beleana Selsa, Teneiro |
| `myrish` | Myr | Attested forms | Vaeseros, Irenaros Thyremon |
| `norvoshi` | Norvos | Inferred | Rhomordo, Vanoros |
| `pentoshi` | Pentos | Attested forms | Darion, Daroro Domaetis |
| `qohorikhi` | Qohor | Inferred | Dhaqoor, Ghoror |
| `tyroshi` | Tyrosh | Attested forms | Salvonario Alenondo, Ezioalio |
| `volantene` | Volantis | Attested forms | Orasira Seronos, Galys |
| `volantene-old-blood` | Volantene Old Blood | Attested forms | Maelailos, Vaelayphos |

### Valyria and Slaver’s Bay

| Culture ID | Tradition | Basis | Seeded examples |
| --- | --- | --- | --- |
| `valyrian` | Valyrian ancestry | Attested forms | Rhaeatys, Rhaeanys |
| `ghiscari` | Ghiscari | Attested forms | Kir, Rid Shildush |
| `old-ghiscari` | Old Ghis | Invented for play | Drazugh, Zhuruz |
| `astapori` | Astapor | Inferred | Azina, Zalzek Kedhez |
| `yunkish` | Yunkai | Inferred | Yezom, Dhazal |
| `meereenese` | Meereen | Inferred | Dhordahr, Shakarat Rhazyn |
| `new-ghiscari` | New Ghis | Invented for play | Rhora, Shaanir |
| `mantaryan` | Mantarys | Invented for play | Vhorrork, Ozharh |
| `elyrian` | Elyria | Invented for play | Jhaelis, Enaeryora |
| `tolosi` | Tolos | Invented for play | Eldaesh, Kharah |

### Central and eastern Essos

| Culture ID | Tradition | Basis | Seeded examples |
| --- | --- | --- | --- |
| `dothraki` | Dothraki | Attested forms | Ajave, Charan |
| `lhazareen` | Lhazar | Inferred | Nemari, Nirela Varur Luurn |
| `qartheen` | Qarth | Attested forms | Xyroro, Dhoreso Xhea Xynro |
| `qaathi` | Ancient Qaath | Invented for play | Xalam, Aqozh |
| `sarnori` | Sarnor (Tagaez Fen) | Inferred | Rezhid, Ereshse Feraz |
| `saathi` | Saath (Sarnori survivors) | Invented for play | Ireshri, Daelor |
| `omber` | Kingdom of Omber | Invented for play | Tromil, Elgal |
| `ibbenese` | Ibben | Inferred | Kobbunn, Moggog |
| `n-ghai` | Nefer and N'Ghai | Invented for play | Rhoaiy Xaier, Nharu |
| `jogos-nhai` | Jogos Nhai | Inferred | Yelun, Nohek |
| `yi-tish` | Yi Ti | Inferred | Mao Cou, Hao Tou |
| `lengii` | Southern Leng (Lengii) | Invented for play | Nariyo, Neiyo Esune |
| `leng-yitish` | Northern Leng (YiTish) | Invented for play | Yin Ahin, Sao Yan |
| `asshai` | Asshai | Invented for play | Melorei, Neshara |
| `shadow-men` | Shadow Men of the Shadow Lands | Invented for play | Zhaliss, Yzhnesh |
| `hyrkoon` | Patrimony of Hyrkoon | Invented for play | Tiriari, Shasha |
| `bayasabhad` | Bayasabhad | Invented for play | Nadoon, Liruamir |
| `shamyriana` | Shamyriana | Invented for play | Iryalani, Rimainari |
| `kayakayanaya` | Kayakayanaya | Invented for play | Rayalaya, Savauki |

### Summer Sea

| Culture ID | Tradition | Basis | Seeded examples |
| --- | --- | --- | --- |
| `summer-islander` | Summer Islanders | Attested forms | Loamba, Dalada Dhonu |
| `naathi` | Naath | Inferred | Landei, Laendei |

## Groups and places without a dedicated profile

- **Beyond the Wall.** Individual Vale mountain clans (Stone Crows, Burned Men, Painted Dogs, Black Ears, Moon Brothers and Milk Snakes), Unnamed Free Folk clans, Others. Distinct clan-specific naming traditions are too sparsely recorded. The Vale mountain clans have a shared profile. The named Free Folk variants have their own optional play profiles. No usable personal names are published for the Others.
- **Mixed ports and islands.** Basilisk Isles corsair settlements, Stepstones, Disputed Lands, Summer Island subdivisions (Walano, Omboru, Jhala). The ports are mixed: use the character's known origin. The Summer Isles use their own shared profile; the books do not establish separate personal naming traditions for each island.
- **Eastern and southern frontiers.** Sothoryi (Brindled Men) and other reported peoples of Sothoryos, Thousand Islanders, Mossovy, Ulthos, Marahai, Ulos, Great and Little Moraq, Pahryos, Faros, Isle of Toads inhabitants, Island of Leng (unspecified north or south), Land of the Shrykes, Cities of the Bloodless Men, City of the Winged Men, Carcosa. Some are mapped or reported places and peoples with scant personal-name evidence. For Leng, choose Northern Leng or Southern Leng only when the character's origin is established.
- **Legendary, lost or poorly recorded.** Ifequevron, Jhogwin, Lorathi Mazemakers, Fisher Queens and their subjects, Great Empire of the Dawn, Lost peoples named only in exploration accounts. Reports do not give a usable personal naming tradition. The living Lorathi and historical Sarnori retain separate profiles.

The geography references include distinct peoples, mixed ports, ancient ruins and territories described by outsiders. [Basilisk Isles](https://awoiaf.westeros.org/index.php/Basilisk_Isles), [Sothoryos](https://awoiaf.westeros.org/index.php/Sothoryos), [Thousand Islands](https://awoiaf.westeros.org/index.php/Thousand_Islands), [Essos](https://awoiaf.westeros.org/index.php/Essos).
