import type {
  DcsaServiceSchedule,
  DcsaPointToPoint,
  DcsaCutOffTime,
  DcsaCutOffCode,
} from '../../backend/carriers/hapagLloydScheduleAdapter.ts';
import {
  DEMO_SCHEDULE_SNAPSHOTS,
  DEMO_FREIGHT_RATE_OFFERS,
  PORT_MAP,
} from './oceanDomain.ts';
import * as source from '../../backend/carriers/hapagLloydScheduleAdapter.ts';
export function buildMockDcsaVesselScheduleFixtures(): DcsaServiceSchedule[] {
  return [
    {
      carrierServiceCode: 'FE3',
      carrierServiceName: 'Example service 07',
      universalServiceReference: 'CE-00080',
      vesselSchedules: [
        {
          isDummyVessel: false,
          vessel: {
            vesselIMONumber: '9801016',
            name: 'EXAMPLE VOYAGER AK',
            flag: 'DK',
            callSign: 'ZZX006',
            operatorCarrierCode: 'HLCU',
            operatorCarrierCodeListProvider: 'SMDG',
          },
          transportCalls: [
            {
              portVisitReference: 'CE-00075',
              transportCallReference: 'CE-00082',
              carrierImportVoyageNumber: '414X',
              carrierExportVoyageNumber: '414X',
              universalImportVoyageReference: '659X',
              universalExportVoyageReference: '659X',
              location: {
                locationName: 'Tanjung Pelepas',
                UNLocationCode: 'MYTPP',
                facilitySMDGCode: 'PTP',
              },
              cutOffTimes: [
                {
                  cutOffDateTimeCode: 'FCO',
                  cutOffDateTime: '2026-10-30T18:00:00+08:00',
                },
              ],
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-10-30T20:00:00+08:00',
                },
                {
                  eventTypeCode: 'DEPA',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-11-01T02:00:00+08:00',
                },
              ],
            },
            {
              portVisitReference: 'CE-00074',
              transportCallReference: 'CE-00081',
              carrierImportVoyageNumber: '414X',
              carrierExportVoyageNumber: '413X',
              universalImportVoyageReference: '659X',
              universalExportVoyageReference: '658X',
              location: {
                locationName: 'Hamburg',
                UNLocationCode: 'DEHAM',
                facilitySMDGCode: 'CTA',
              },
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-11-27T15:00:00+01:00',
                },
                {
                  eventTypeCode: 'DEPA',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-11-29T06:00:00+01:00',
                },
              ],
            },
          ],
        },
        {
          isDummyVessel: false,
          vessel: {
            vesselIMONumber: '9801022',
            name: 'EXAMPLE VOYAGER AH',
            flag: 'DE',
            callSign: 'ZZX005',
            operatorCarrierCode: 'HLCU',
            operatorCarrierCodeListProvider: 'SMDG',
          },
          transportCalls: [
            {
              portVisitReference: 'CE-00094',
              transportCallReference: 'CE-00084',
              carrierImportVoyageNumber: '409X',
              carrierExportVoyageNumber: '409X',
              universalImportVoyageReference: '659X',
              universalExportVoyageReference: '659X',
              location: {
                locationName: 'TP. Hồ Chí Minh (Cái Mép)',
                UNLocationCode: 'VNSGN',
                facilitySMDGCode: 'CMIT',
              },
              cutOffTimes: [
                {
                  cutOffDateTimeCode: 'FCO',
                  cutOffDateTime: '2026-10-28T23:59:00+07:00',
                },
              ],
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'EST',
                  eventDateTime: '2026-10-30T06:00:00+07:00',
                },
                {
                  eventTypeCode: 'DEPA',
                  eventClassifierCode: 'EST',
                  eventDateTime: '2026-10-30T20:00:00+07:00',
                },
              ],
            },
            {
              portVisitReference: 'CE-00076',
              transportCallReference: 'CE-00083',
              carrierImportVoyageNumber: '409X',
              carrierExportVoyageNumber: '408X',
              location: {
                locationName: 'Rotterdam',
                UNLocationCode: 'NLRTM',
                facilitySMDGCode: 'ECT',
              },
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'EST',
                  eventDateTime: '2026-11-26T08:00:00+01:00',
                },
              ],
            },
          ],
        },
      ],
    },
    {
      carrierServiceCode: 'AFN',
      carrierServiceName: 'Example service 04',
      universalServiceReference: 'CE-00077',
      vesselSchedules: [
        {
          isDummyVessel: false,
          vessel: {
            vesselIMONumber: '9801005',
            name: 'EXAMPLE VOYAGER AQ',
            flag: 'LR',
            callSign: 'ZZX003',
            operatorCarrierCode: 'HLCU',
            operatorCarrierCodeListProvider: 'SMDG',
          },
          transportCalls: [
            {
              portVisitReference: 'CE-00093',
              transportCallReference: 'CE-00079',
              carrierImportVoyageNumber: '416X',
              carrierExportVoyageNumber: '416X',
              location: {
                locationName: 'Hải Phòng',
                UNLocationCode: 'VNHPH',
                facilitySMDGCode: 'HHIT',
              },
              cutOffTimes: [
                {
                  cutOffDateTimeCode: 'FCO',
                  cutOffDateTime: '2026-10-23T17:00:00+07:00',
                },
                {
                  cutOffDateTimeCode: 'VCO',
                  cutOffDateTime: '2026-10-23T12:00:00+07:00',
                },
                {
                  cutOffDateTimeCode: 'DCO',
                  cutOffDateTime: '2026-10-22T16:00:00+07:00',
                },
              ],
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-10-25T02:00:00+07:00',
                },
                {
                  eventTypeCode: 'DEPA',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-10-25T14:30:00+07:00',
                },
              ],
            },
            {
              portVisitReference: 'CE-00075',
              transportCallReference: 'CE-00078',
              carrierImportVoyageNumber: '416X',
              carrierExportVoyageNumber: '415X',
              location: {
                locationName: 'Tanjung Pelepas',
                UNLocationCode: 'MYTPP',
                facilitySMDGCode: 'PTP',
              },
              timestamps: [
                {
                  eventTypeCode: 'ARRI',
                  eventClassifierCode: 'PLN',
                  eventDateTime: '2026-10-30T08:00:00+08:00',
                },
              ],
            },
          ],
        },
      ],
    },
  ];
}

export function buildMockDcsaPointToPointFixtures(): DcsaPointToPoint[] {
  const hlDemoSchedules = DEMO_SCHEDULE_SNAPSHOTS.filter(
    (s) => s.carrierCode === 'HLCU',
  );

  return hlDemoSchedules.map((sched, idx) => {
    const toIsoWithOffset = (dateTimeStr: string, tz: string) => {
      if (!dateTimeStr || dateTimeStr === 'Not provided') return undefined;
      const [d, t] = dateTimeStr.split(' ');
      const offsetMatch = tz.match(/UTC([+-])(\d+)/);
      let suffix = 'Z';
      if (offsetMatch) {
        const sign = offsetMatch[1];
        const hh = String(offsetMatch[2]).padStart(2, '0');
        suffix = `${sign}${hh}:00`;
      }
      return `${d}T${t || '00:00'}:00${suffix}`;
    };

    const cutOffTimes: DcsaCutOffTime[] = [];
    for (const co of sched.cutOffs) {
      if (co.status === 'PROVIDED_IN_SNAPSHOT' && co.timestamp) {
        const dcsaCode: DcsaCutOffCode =
          co.code === 'FCL'
            ? 'FCO'
            : co.code === 'VGM'
              ? 'VCO'
              : co.code === 'DOC'
                ? 'DCO'
                : 'DGC';
        const iso = toIsoWithOffset(
          co.timestamp,
          co.timezone || sched.etdTimezone,
        );
        if (iso) {
          cutOffTimes.push({
            cutOffDateTimeCode: dcsaCode,
            cutOffDateTime: iso,
          });
        }
      }
    }

    return {
      _fixtureId: sched.id,
      _optionLabel: sched.optionLabel,
      _notes: sched.notes,
      solutionNumber: idx + 1,
      receiptTypeAtOrigin: 'CY',
      deliveryTypeAtDestination: 'CY',
      transitTime: sched.transitDays!,
      placeOfReceipt: {
        facilityTypeCode: 'POTE',
        dateTime: toIsoWithOffset(sched.etd, sched.etdTimezone),
        location: {
          locationName: sched.pol.name,
          UNLocationCode: sched.pol.unlocode,
          ...(sched.originTerminal &&
          sched.originTerminal !== 'Not specified in snapshot'
            ? {
                facility: {
                  facilityCode: sched.originTerminal,
                  facilityCodeListProvider: 'SMDG',
                },
              }
            : {}),
        },
      },
      placeOfDelivery: {
        facilityTypeCode: 'POTE',
        dateTime: toIsoWithOffset(sched.eta, sched.etaTimezone),
        location: {
          locationName: sched.pod.name,
          UNLocationCode: sched.pod.unlocode,
          ...(sched.destinationTerminal &&
          sched.destinationTerminal !== 'Not specified in snapshot'
            ? {
                facility: {
                  facilityCode: sched.destinationTerminal,
                  facilityCodeListProvider: 'SMDG',
                },
              }
            : {}),
        },
      },
      cutOffTimes,
      legs: sched.legs.map((leg) => ({
        sequenceNumber: leg.legSequence,
        transport: {
          modeOfTransport: 'VESSEL',
          universalServiceReference: `SR000${leg.legSequence}A`,
          universalExportVoyageReference: leg.voyageNumber,
          vessel: {
            vesselIMONumber: leg.imoNumber,
            name: leg.vesselName,
            operatorCarrierCode: 'HLCU',
            operatorCarrierCodeListProvider: 'SMDG',
          },
          servicePartners: [
            {
              carrierCode: 'HLCU',
              carrierCodeListProvider: 'SMDG',
              carrierServiceName:
                leg.role === 'FEEDER'
                  ? 'Example service 03'
                  : 'Example service 06',
              carrierServiceCode: leg.role === 'FEEDER' ? 'AFN' : 'FE3',
              carrierExportVoyageNumber: leg.voyageNumber,
            },
          ],
        },
        departure: {
          facilityTypeCode: 'POTE',
          dateTime: toIsoWithOffset(leg.etd, leg.etdTimezone),
          location: {
            locationName: leg.polName,
            UNLocationCode: leg.polCode,
            ...(leg.originTerminal &&
            leg.originTerminal !== 'Not specified in snapshot'
              ? {
                  facility: {
                    facilityCode: leg.originTerminal,
                    facilityCodeListProvider: 'SMDG',
                  },
                }
              : {}),
          },
        },
        arrival: {
          facilityTypeCode: 'POTE',
          dateTime: toIsoWithOffset(leg.eta, leg.etaTimezone),
          location: {
            locationName: leg.podName,
            UNLocationCode: leg.podCode,
            ...(leg.destinationTerminal &&
            leg.destinationTerminal !== 'Not specified in snapshot'
              ? {
                  facility: {
                    facilityCode: leg.destinationTerminal,
                    facilityCodeListProvider: 'SMDG',
                  },
                }
              : {}),
          },
        },
      })),
    };
  });
}
