from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import List, Dict, Any
from agents import agency_graph
from site_research import catalog_from_research, research_site
from urllib3.exceptions import HTTPError

app = FastAPI(title="RAGUSA LTD Agency OS Backend")

# Allow CORS for React Frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

class SKUInput(BaseModel):
    producto: str
    rubro: str
    search_volume: str = "Unknown"
    cpc_estimate: str = "Unknown"
    competition: str = "Alta"
    ubicacion: str = ""
    url_final: str = ""

class CampaignRequest(BaseModel):
    business_name: str
    website_url: str
    skus: List[SKUInput]



class CatalogRequest(BaseModel):
    website_url: str


@app.post("/api/extract-catalog")
def extract_catalog(request: CatalogRequest):
    try:
        research = research_site(request.website_url)
    except (ValueError, HTTPError) as error:
        raise HTTPException(status_code=422, detail="No se pudo leer el sitio público.") from error
    catalog = catalog_from_research(research)
    return {
        "status": "observed" if catalog else "insufficient_data",
        "catalog": catalog,
        "source": research["url"],
        "title": research["title"],
        "description": research["description"],
        "headings": research["headings"],
    }


@app.post("/api/generate-campaign")
async def generate_campaign(request: CampaignRequest):
    results = []
    
    for i, sku in enumerate(request.skus):
        # Initialize graph state
        initial_state = {
            "business_url": request.website_url,
            "business_name": request.business_name,
            "target_sku": sku.dict(),
            "scraped_context": "",
            "generated_rsa": {},
            "validation_feedback": "",
            "is_valid": False,
            "retry_count": 0
        }
        
        try:
            # Run the graph synchronously
            final_state = agency_graph.invoke(initial_state)
            
            results.append({
                "row": sku.dict(),
                "rsa": final_state["generated_rsa"]
            })
        except Exception as e:
             results.append({
                "row": sku.dict(),
                "rsa": {"error": str(e)}
            })
            
    return {"status": "completed", "results": results}

# Endpoint to test basic connectivity
@app.get("/api/health")
async def health_check():
    return {"status": "ok", "message": "True AI Agency OS Backend running"}
